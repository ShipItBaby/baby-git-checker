module.exports = {
  apps: [
    {
      name: 'git-repo-tracker',
      script: 'src/index.js',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '200M',
      env: {
        NODE_ENV: 'production',
        POLL_INTERVAL_MINUTES: '5'
      }
    }
  ]
};
