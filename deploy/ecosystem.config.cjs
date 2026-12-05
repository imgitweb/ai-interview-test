// pm2 start deploy/ecosystem.config.cjs && pm2 save && pm2 startup
module.exports = {
  apps: [
    { name: 'api', script: 'dist/api/server.js', cwd: '/srv/backend', node_args: '--enable-source-maps', max_memory_restart: '500M' },
    { name: 'worker', script: 'dist/worker/index.js', cwd: '/srv/backend', node_args: '--enable-source-maps', max_memory_restart: '400M' },
    // The agent forks one process per interview; give it most of the box.
    { name: 'agent', script: 'dist/agent/agent.js', args: 'start', cwd: '/srv/backend', node_args: '--enable-source-maps', kill_timeout: 30000 },
  ],
};
