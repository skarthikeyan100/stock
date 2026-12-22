// pm2 app for the remote server: `pm2 start ecosystem.config.js` (first time), then `pm2 restart|stop icici`.
module.exports = {
    apps: [{
        name: 'icici',
        script: './scripts/pm2-icici.sh',
        interpreter: 'bash',
        cwd: __dirname,
        autorestart: true,
        max_restarts: 10,
        min_uptime: '30s',
        restart_delay: 5000,
        kill_timeout: 15000,
        out_file: '/dev/null',   // the orchestrator log is written by scripts/orchestrator-log.sh
        error_file: './logs/pm2-icici-error.log',
        env: { TZ: 'Asia/Kolkata' },
    }],
};
