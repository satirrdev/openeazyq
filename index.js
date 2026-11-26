require('dotenv').config();
const http = require('http');
const { acquireInstanceLock } = require('./single_instance_lock');

// Acquire before loading the bot or provider registry so duplicate processes
// cannot initialize either subsystem.
const releaseInstanceLock = acquireInstanceLock();

const TelegramBot = require('node-telegram-bot-api');
const botModule = require('./bot');
const { startBackupScheduler } = require('./backup');
const { startProviderHealthScheduler, stopProviderHealthScheduler } = require('./providers');
const { startPanelServer, stopPanelServer } = require('./panel');
const { livenessHandler } = require('./health');

const PORT = Number(process.env.PORT) || 3000;
const PANEL_PORT = Number(process.env.PANEL_PORT) || 5050;
const token = process.env.TELEGRAM_BOT_TOKEN;
let botReady = false;
let shuttingDown = false;
let shutdownPromise = null;

const healthServer = http.createServer(livenessHandler);
healthServer.listen(PORT, () => {
  console.log(`Health server listening on port ${PORT}`);
});

startPanelServer(PANEL_PORT);
startProviderHealthScheduler();

if (!token) {
  console.error('TELEGRAM_BOT_TOKEN tidak ada di .env.');
  releaseInstanceLock();
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: { autoStart: false, autoRestart: true } });
botModule.register(bot);
startBackupScheduler(bot);

async function refreshBotReadiness() {
  if (shuttingDown) {
    botReady = false;
    return;
  }
  try {
    await bot.getMe();
    botReady = Boolean(bot.isPolling && bot.isPolling()) && !shuttingDown;
  } catch (error) {
    botReady = false;
    console.error('[Health] Telegram readiness check failed:', error.message);
  }
}

bot.on('polling_error', (error) => {
  botReady = false;
  console.error('[Bot] Polling error:', error.message);
});
bot.on('error', (error) => {
  botReady = false;
  console.error('[Bot] Error event:', error.message);
});

const readinessInterval = setInterval(refreshBotReadiness, 30000);
if (typeof readinessInterval.unref === 'function') readinessInterval.unref();

const pollingPromise = bot.startPolling();
pollingPromise.catch((error) => {
  botReady = false;
  console.error('[Bot] Polling stopped unexpectedly:', error.message);
  if (!shuttingDown) gracefulShutdown('polling failure', 1);
});
refreshBotReadiness();

function gracefulShutdown(signal, exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  botReady = false;
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  clearInterval(readinessInterval);

  try { stopProviderHealthScheduler(); } catch (error) {
    console.error('[Shutdown] Provider scheduler stop failed:', error.message);
  }
  try { stopPanelServer(); } catch (error) {
    console.error('[Shutdown] Panel stop failed:', error.message);
  }

  const closeHealthServer = new Promise((resolve) => {
    if (!healthServer.listening) return resolve();
    healthServer.close(() => resolve());
  });
  const stopPolling = bot && typeof bot.stopPolling === 'function'
    ? bot.stopPolling({ cancel: true, reason: 'Graceful shutdown' }).catch(() => {})
    : Promise.resolve();

  shutdownPromise = Promise.allSettled([closeHealthServer, stopPolling]).then(() => {
    try { releaseInstanceLock(); } catch (error) {
      console.error('[Shutdown] Lock release failed:', error.message);
    }
    process.exit(exitCode);
  });
  const forceExitTimer = setTimeout(() => {
    try { releaseInstanceLock(); } catch (_) {}
    process.exit(exitCode || 1);
  }, 10000);
  if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();
  return shutdownPromise;
}

process.on('uncaughtException', (error) => {
  console.error('[Runtime] Uncaught exception:', error && error.message ? error.message : String(error));
  gracefulShutdown('uncaught exception', 1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Runtime] Unhandled rejection:', reason && reason.message ? reason.message : String(reason));
  gracefulShutdown('unhandled rejection', 1);
});
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
