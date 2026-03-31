/**
 * CORE CONVEXITY — DISCORD AGENT BOT
 *
 * Bridges Discord messages to Claude Code CLI on your Mac Mini.
 * You text it, it runs Claude Code, reports back, and waits for
 * your "deploy" command before pushing to Vercel.
 *
 * Security: Only responds to YOUR Discord user ID.
 */

const { Client, GatewayIntentBits, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// Load .env file
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf-8').split('\n').forEach(line => {
    line = line.trim();
    if (line && !line.startsWith('#') && line.includes('=')) {
      const [k, ...v] = line.split('=');
      if (!process.env[k.trim()]) process.env[k.trim()] = v.join('=').trim();
    }
  });
}

// ─── CONFIG ──────────────────────────────────────────────
const CONFIG = {
  // Discord bot token — set via env or paste here (keep secret!)
  DISCORD_TOKEN: process.env.DISCORD_BOT_TOKEN || '',

  // YOUR Discord user ID — bot only responds to you
  // Right-click yourself in Discord → Copy User ID (enable Developer Mode first)
  OWNER_ID: process.env.DISCORD_OWNER_ID || '',

  // Channel ID where bot operates (optional — leave empty to work in any DM)
  CHANNEL_ID: process.env.DISCORD_CHANNEL_ID || '',

  // Affiliate channel — auto-respond with Whop Affiliates link
  AFFILIATE_CHANNEL_ID: process.env.DISCORD_AFFILIATE_CHANNEL_ID || '1485197380805464165',

  // Affiliate ticket category — watch for new ticket channels here
  AFFILIATE_CATEGORY_ID: process.env.DISCORD_AFFILIATE_CATEGORY_ID || '1485191943343444069',

  // Whop API — affiliate management
  WHOP_API_KEY: process.env.WHOP_API_KEY || '',
  WHOP_COMPANY_ID: process.env.WHOP_COMPANY_ID || '',

  // Path to Core Convexity repo on Mac Mini
  REPO_PATH: process.env.REPO_PATH || path.join(process.env.HOME, 'Desktop', 'Core Convexity App'),

  // Git remote branch
  GIT_BRANCH: 'main',

  // Max Claude Code execution time (10 minutes)
  MAX_EXEC_TIME: 10 * 60 * 1000,

  // Health check endpoints (Vercel production URLs)
  HEALTH_ENDPOINTS: [
    // Add your Vercel URLs here
    // 'https://your-app.vercel.app/api/health',
  ],

  // Log file
  LOG_FILE: path.join(__dirname, 'agent-bot.log'),
};

// ─── STATE ───────────────────────────────────────────────
let isRunning = false;
let pendingDeploy = null; // { diff, branch, message }
let lastHealthCheck = null;

// ─── LOGGING ─────────────────────────────────────────────
function log(msg) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(CONFIG.LOG_FILE, line + '\n');
  } catch (e) { /* ignore */ }
}

// ─── WHOP AFFILIATE API ─────────────────────────────────
async function createWhopAffiliate(userIdentifier) {
  const res = await fetch('https://api.whop.com/api/v1/affiliates', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${CONFIG.WHOP_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      company_id: CONFIG.WHOP_COMPANY_ID,
      user_identifier: userIdentifier,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Whop API ${res.status}: ${text}`);
  }

  return res.json();
}

// ─── DISCORD CLIENT ──────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
});

client.once('ready', () => {
  log(`Bot online as ${client.user.tag}`);
  log(`Owner ID: ${CONFIG.OWNER_ID}`);
  log(`Affiliate category: ${CONFIG.AFFILIATE_CATEGORY_ID}`);
  log(`Repo: ${CONFIG.REPO_PATH}`);
  client.user.setActivity('Core Convexity Agent', { type: 3 }); // "Watching"
});

// ─── TICKET TOOL AFFILIATE WATCHER ──────────────────────
// When Ticket Tool creates a new channel in the affiliate category,
// watch for the ticket embed that contains the user's email, then
// auto-register them as a Whop affiliate.
client.on('channelCreate', async (channel) => {
  // Only watch channels created in the affiliate ticket category
  if (channel.parentId !== CONFIG.AFFILIATE_CATEGORY_ID) return;
  log(`New ticket channel detected: #${channel.name} (${channel.id})`);

  // Wait for Ticket Tool to post the ticket embed with user info
  const collector = channel.createMessageCollector({
    filter: (m) => m.author.bot, // Ticket Tool is a bot
    time: 60000, // listen for 60 seconds
    max: 5,
  });

  collector.on('collect', async (m) => {
    // Look for email in embeds or message content
    let email = null;

    // Check embeds (Ticket Tool usually posts an embed with form answers)
    for (const embed of m.embeds) {
      const text = (embed.description || '') + ' ' +
        (embed.fields || []).map(f => `${f.name} ${f.value}`).join(' ');
      const match = text.match(/[\w.+-]+@[\w.-]+\.\w+/);
      if (match) {
        email = match[0];
        break;
      }
    }

    // Check plain message content too
    if (!email) {
      const match = m.content.match(/[\w.+-]+@[\w.-]+\.\w+/);
      if (match) email = match[0];
    }

    if (!email) return;

    log(`Found email in ticket #${channel.name}: ${email}`);
    collector.stop();

    // Register as Whop affiliate
    if (CONFIG.WHOP_API_KEY && CONFIG.WHOP_COMPANY_ID) {
      try {
        const affiliate = await createWhopAffiliate(email);
        log(`Whop affiliate registered via ticket: ${email} → ${affiliate.id}`);

        const embed = new EmbedBuilder()
          .setColor(0x00CC66)
          .setTitle('Affiliate Registered!')
          .setDescription(
            `You've been registered as a Core Convexity affiliate.\n\n` +
            `**Affiliate ID:** \`${affiliate.id}\`\n` +
            `**Email:** ${email}\n\n` +
            `Head to **[whopaffiliates.com](https://whopaffiliates.com)** to view your dashboard and grab your referral links.`
          )
          .setTimestamp()
          .setFooter({ text: 'Core Convexity Affiliate Program' });

        await channel.send({ embeds: [embed] });
      } catch (e) {
        log(`Whop affiliate registration failed for ${email}: ${e.message}`);
        await channel.send(`⚠️ Could not auto-register affiliate for ${email}. Error: ${e.message}`);
      }
    }
  });
});

// ─── AUTH CHECK ──────────────────────────────────────────
function isOwner(msg) {
  return msg.author.id === CONFIG.OWNER_ID;
}

// ─── RUN SHELL COMMAND ───────────────────────────────────
function runCommand(cmd, cwd) {
  try {
    return execSync(cmd, {
      cwd: cwd || CONFIG.REPO_PATH,
      encoding: 'utf-8',
      timeout: 30000,
    }).trim();
  } catch (e) {
    return `ERROR: ${e.message}`;
  }
}

// ─── RUN CLAUDE CODE ─────────────────────────────────────
function runClaudeCode(prompt) {
  return new Promise((resolve, reject) => {
    let output = '';
    let errorOutput = '';

    const proc = spawn('claude', [
      '--print',           // Non-interactive, print output
      '--dangerously-skip-permissions', // No permission prompts
      '-p', prompt,        // The prompt/task
    ], {
      cwd: CONFIG.REPO_PATH,
      env: { ...process.env, FORCE_COLOR: '0' },
      timeout: CONFIG.MAX_EXEC_TIME,
    });

    proc.stdout.on('data', (data) => {
      output += data.toString();
    });

    proc.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve(output || 'Task completed (no output).');
      } else {
        resolve(`Task finished with code ${code}.\n\nOutput:\n${output}\n\nErrors:\n${errorOutput}`);
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn Claude Code: ${err.message}`));
    });

    // Timeout kill
    setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error('Claude Code timed out after 10 minutes.'));
    }, CONFIG.MAX_EXEC_TIME);
  });
}

// ─── SPLIT LONG MESSAGES ─────────────────────────────────
function splitMessage(text, maxLen = 1900) {
  const chunks = [];
  while (text.length > 0) {
    if (text.length <= maxLen) {
      chunks.push(text);
      break;
    }
    // Find last newline before maxLen
    let splitAt = text.lastIndexOf('\n', maxLen);
    if (splitAt === -1 || splitAt < 100) splitAt = maxLen;
    chunks.push(text.substring(0, splitAt));
    text = text.substring(splitAt);
  }
  return chunks;
}

// ─── SEND RESPONSE ───────────────────────────────────────
async function sendResponse(channel, text, title) {
  if (text.length <= 1900) {
    const embed = new EmbedBuilder()
      .setColor(0xFF6200) // Core Convexity orange
      .setTitle(title || 'Agent Response')
      .setDescription('```\n' + text.substring(0, 4000) + '\n```')
      .setTimestamp()
      .setFooter({ text: 'Core Convexity Agent' });
    await channel.send({ embeds: [embed] });
  } else {
    // Send as file attachment for long outputs
    const buffer = Buffer.from(text, 'utf-8');
    const attachment = new AttachmentBuilder(buffer, { name: 'agent-output.txt' });
    const embed = new EmbedBuilder()
      .setColor(0xFF6200)
      .setTitle(title || 'Agent Response')
      .setDescription('Output was too long — attached as file.')
      .setTimestamp()
      .setFooter({ text: 'Core Convexity Agent' });
    await channel.send({ embeds: [embed], files: [attachment] });
  }
}

// ─── COMMAND HANDLERS ────────────────────────────────────

async function handleStatus(msg) {
  const gitStatus = runCommand('git status --short');
  const gitBranch = runCommand('git branch --show-current');
  const gitLog = runCommand('git log --oneline -5');
  const ports = runCommand('lsof -i :3000 -i :5001 -i :5002 -i :5003 -i :5004 -i :5005 -i :5006 -i :8777 -t 2>/dev/null || echo "No servers running"');
  const uptime = runCommand('uptime');

  const embed = new EmbedBuilder()
    .setColor(0xFF6200)
    .setTitle('📊 Core Convexity Status')
    .addFields(
      { name: 'Branch', value: '`' + gitBranch + '`', inline: true },
      { name: 'Uptime', value: '`' + uptime.split('up ')[1]?.split(',')[0] || uptime + '`', inline: true },
      { name: 'Servers', value: '```\n' + (ports.includes('No servers') ? '❌ None running' : '✅ Active PIDs: ' + ports.replace(/\n/g, ', ')) + '\n```' },
      { name: 'Git Status', value: '```\n' + (gitStatus || 'Clean — no changes') + '\n```' },
      { name: 'Recent Commits', value: '```\n' + gitLog + '\n```' },
    )
    .setTimestamp()
    .setFooter({ text: 'Core Convexity Agent' });

  await msg.channel.send({ embeds: [embed] });
}

async function handleDiff(msg) {
  const diff = runCommand('git diff --stat && echo "---FULL---" && git diff');
  if (!diff || diff === '---FULL---') {
    await msg.reply('No changes to show.');
    return;
  }
  await sendResponse(msg.channel, diff, '📝 Current Diff');
}

async function handleDeploy(msg) {
  if (!pendingDeploy) {
    // Check if there are committed but unpushed changes
    const ahead = runCommand('git log origin/main..HEAD --oneline');
    if (!ahead) {
      await msg.reply('Nothing to deploy. No unpushed commits.');
      return;
    }
    pendingDeploy = { message: 'Manual deploy' };
  }

  await msg.reply('🚀 Pushing to Vercel...');

  try {
    const pushResult = runCommand(`git push origin ${CONFIG.GIT_BRANCH}`);
    pendingDeploy = null;

    const embed = new EmbedBuilder()
      .setColor(0x00CC66)
      .setTitle('✅ Deployed to Vercel')
      .setDescription('Push successful. Vercel will auto-deploy.')
      .addFields({ name: 'Output', value: '```\n' + (pushResult || 'Push completed') + '\n```' })
      .setTimestamp();

    await msg.channel.send({ embeds: [embed] });
  } catch (e) {
    await msg.reply('❌ Deploy failed: ' + e.message);
  }
}

async function handleServers(msg, action) {
  if (action === 'start') {
    await msg.reply('🚀 Starting all Core Convexity services...');
    const result = runCommand('bash START_CORE_CONVEXITY.command &');
    await msg.reply('Services starting. Use `status` to check in a few seconds.');
  } else if (action === 'stop') {
    const result = runCommand('lsof -ti :3000 -ti :5001 -ti :5002 -ti :5003 -ti :5004 -ti :5005 -ti :5006 -ti :8777 | xargs kill -9 2>/dev/null || echo "Nothing to stop"');
    await msg.reply('🛑 All services stopped.');
  } else if (action === 'restart') {
    runCommand('lsof -ti :3000 -ti :5001 -ti :5002 -ti :5003 -ti :5004 -ti :5005 -ti :5006 -ti :8777 | xargs kill -9 2>/dev/null');
    await msg.reply('Restarting...');
    runCommand('bash START_CORE_CONVEXITY.command &');
    await msg.reply('✅ Services restarting.');
  }
}

async function handleScrape(msg, type) {
  await msg.reply(`🔄 Running ${type} scraper...`);

  let cmd;
  if (type === 'congress') {
    cmd = 'python3 congress_scraper.py --year 2026';
  } else if (type === 'insider' || type === 'edgar') {
    const args = msg.content.split(' ').slice(2).join(' ').toUpperCase();
    cmd = args ? `python3 edgar_form4_scraper.py ${args}` : 'python3 edgar_form4_scraper.py --full';
  } else {
    await msg.reply('Unknown scraper. Use `scrape congress` or `scrape insider AAPL TSLA`');
    return;
  }

  try {
    const result = runCommand(cmd);
    await sendResponse(msg.channel, result, `📊 ${type.toUpperCase()} Scraper Results`);
  } catch (e) {
    await msg.reply('❌ Scraper failed: ' + e.message);
  }
}

async function handleSearch(msg, query) {
  const result = runCommand(`grep -r "${query}" data/ --include="*.csv" -l 2>/dev/null | head -20`);
  if (!result) {
    await msg.reply(`No results for "${query}" in data files.`);
    return;
  }

  // Get actual matching lines
  const lines = runCommand(`grep -r "${query}" data/ --include="*.csv" -h 2>/dev/null | head -30`);
  await sendResponse(msg.channel, `Files:\n${result}\n\nMatches:\n${lines}`, `🔍 Search: ${query}`);
}

async function handleHealth(msg) {
  if (CONFIG.HEALTH_ENDPOINTS.length === 0) {
    await msg.reply('No health endpoints configured. Add Vercel URLs to CONFIG.HEALTH_ENDPOINTS in bot.js');
    return;
  }

  await msg.reply('🏥 Running health checks...');
  const results = [];

  for (const url of CONFIG.HEALTH_ENDPOINTS) {
    try {
      const start = Date.now();
      const resp = await fetch(url, { timeout: 10000 });
      const elapsed = Date.now() - start;
      results.push(`${resp.ok ? '✅' : '❌'} ${url} — ${resp.status} (${elapsed}ms)`);
    } catch (e) {
      results.push(`❌ ${url} — ${e.message}`);
    }
  }

  lastHealthCheck = { time: new Date(), results };
  await sendResponse(msg.channel, results.join('\n'), '🏥 Health Check');
}

async function handleClaudeTask(msg, task) {
  if (isRunning) {
    await msg.reply('⏳ Already running a task. Wait for it to finish or use `cancel`.');
    return;
  }

  isRunning = true;
  await msg.reply('🤖 Working on it...');

  try {
    // Prepend context about the project
    const fullPrompt = `You are managing the Core Convexity App — a trading terminal with 40 users on Vercel. The repo is at ${CONFIG.REPO_PATH}. Do NOT push to git or deploy without being told to. Make changes, test locally if possible, then report what you did.\n\nTask: ${task}`;

    const result = await runClaudeCode(fullPrompt);

    // Check if files were changed
    const gitStatus = runCommand('git status --short');

    if (gitStatus) {
      // Stage and commit changes
      runCommand('git add -A');
      const commitMsg = `agent: ${task.substring(0, 72)}`;
      runCommand(`git commit -m "${commitMsg.replace(/"/g, '\\"')}"`);

      pendingDeploy = { message: commitMsg };

      const diff = runCommand('git diff HEAD~1 --stat');

      await sendResponse(msg.channel, result, '✅ Task Complete');

      const deployEmbed = new EmbedBuilder()
        .setColor(0xFFCC00)
        .setTitle('📦 Changes Ready to Deploy')
        .setDescription('Files changed:\n```\n' + diff + '\n```\n\n**Reply `deploy` to push to Vercel, or `diff` to see full changes.**')
        .setTimestamp();

      await msg.channel.send({ embeds: [deployEmbed] });
    } else {
      await sendResponse(msg.channel, result, '✅ Task Complete (No File Changes)');
    }
  } catch (e) {
    await msg.reply('❌ Task failed: ' + e.message);
  } finally {
    isRunning = false;
  }
}

// ─── MESSAGE HANDLER ─────────────────────────────────────
client.on('messageCreate', async (msg) => {
  // Ignore bots
  if (msg.author.bot) return;

  // ── Affiliate channel auto-responder (works for ALL users) ──
  if (msg.channel.id === CONFIG.AFFILIATE_CHANNEL_ID) {
    try {
      let affiliateInfo = null;
      let affiliateMsg = '';

      // Try to register as affiliate via Whop API
      if (CONFIG.WHOP_API_KEY && CONFIG.WHOP_COMPANY_ID) {
        try {
          affiliateInfo = await createWhopAffiliate(msg.author.id);
          log(`Whop affiliate created/found for ${msg.author.username}: ${affiliateInfo.id}`);
          affiliateMsg = `\n\nYou've been automatically registered as an affiliate (ID: \`${affiliateInfo.id}\`). ` +
            `Head over to **[whopaffiliates.com](https://whopaffiliates.com)** to view your dashboard and grab your referral links.`;
        } catch (e) {
          log(`Whop affiliate API failed for ${msg.author.username}: ${e.message}`);
          affiliateMsg = `\n\nHead over to **[whopaffiliates.com](https://whopaffiliates.com)** to sign up and get your referral links.`;
        }
      } else {
        affiliateMsg = `\n\nHead over to **[whopaffiliates.com](https://whopaffiliates.com)** to get started.`;
      }

      const embed = new EmbedBuilder()
        .setColor(0xFF6200)
        .setTitle('Welcome to the Core Convexity Affiliate Program')
        .setDescription(
          `Hey ${msg.author.username}! Thanks for your interest in becoming an affiliate.` +
          affiliateMsg + `\n\n` +
          `If you have any questions, drop them here and we'll get back to you.`
        )
        .setTimestamp()
        .setFooter({ text: 'Core Convexity Affiliate Program' });
      await msg.reply({ embeds: [embed] });
      log(`Affiliate auto-reply sent to ${msg.author.username} (${msg.author.id})`);
    } catch (e) {
      log(`Affiliate auto-reply failed: ${e.message}`);
    }
    return;
  }

  // Owner-only commands below
  if (!isOwner(msg)) return;

  // Only respond in configured channel or DMs
  if (CONFIG.CHANNEL_ID && msg.channel.id !== CONFIG.CHANNEL_ID && !msg.channel.isDMBased()) return;

  const content = msg.content.trim();
  const lower = content.toLowerCase();

  // ── Built-in commands ──
  if (lower === 'status') return handleStatus(msg);
  if (lower === 'diff') return handleDiff(msg);
  if (lower === 'deploy' || lower === 'push') return handleDeploy(msg);
  if (lower === 'health' || lower === 'check') return handleHealth(msg);
  if (lower.startsWith('servers start')) return handleServers(msg, 'start');
  if (lower.startsWith('servers stop')) return handleServers(msg, 'stop');
  if (lower.startsWith('servers restart')) return handleServers(msg, 'restart');
  if (lower.startsWith('scrape ')) return handleScrape(msg, lower.split(' ')[1]);
  if (lower.startsWith('search ')) return handleSearch(msg, content.substring(7));

  if (lower === 'help') {
    const embed = new EmbedBuilder()
      .setColor(0xFF6200)
      .setTitle('⚔ Core Convexity Agent — Commands')
      .setDescription('Send any message to run it as a Claude Code task.\n\nBuilt-in commands:')
      .addFields(
        { name: '`status`', value: 'Git status, branch, servers, recent commits', inline: true },
        { name: '`diff`', value: 'Show current uncommitted changes', inline: true },
        { name: '`deploy`', value: 'Push committed changes to Vercel', inline: true },
        { name: '`health`', value: 'Check Vercel endpoint health', inline: true },
        { name: '`servers start/stop/restart`', value: 'Manage local services', inline: true },
        { name: '`scrape congress`', value: 'Run congress scraper', inline: true },
        { name: '`scrape insider AAPL`', value: 'Run Edgar Form 4 scraper', inline: true },
        { name: '`search TSLA`', value: 'Search all CSV data files', inline: true },
        { name: '`help`', value: 'Show this message', inline: true },
      )
      .setFooter({ text: 'Anything else you type gets sent to Claude Code as a task.' });

    await msg.channel.send({ embeds: [embed] });
    return;
  }

  // ── Everything else → Claude Code task ──
  await handleClaudeTask(msg, content);
});

// ─── START ───────────────────────────────────────────────
if (!CONFIG.DISCORD_TOKEN) {
  console.error('\n❌ DISCORD_BOT_TOKEN not set!\n');
  console.error('Set it in your environment:');
  console.error('  export DISCORD_BOT_TOKEN=your-token-here');
  console.error('  export DISCORD_OWNER_ID=your-discord-user-id');
  console.error('\nOr edit the CONFIG section at the top of bot.js\n');
  process.exit(1);
}

if (!CONFIG.OWNER_ID) {
  console.warn('\n⚠️  DISCORD_OWNER_ID not set — owner-only commands disabled.');
  console.warn('Affiliate auto-responder will still work.\n');
}

log('Starting Core Convexity Agent Bot...');
client.login(CONFIG.DISCORD_TOKEN);
