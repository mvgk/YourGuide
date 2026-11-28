// Kalder appens /api/cron hvert kvarter: indbakke, betalinger og natligt arkiv.
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(fetch(`${env.APP_URL}/api/cron`, { method: 'POST', headers: { 'X-Cron-Key': env.CRON_KEY } }).then(async (res) => {
      if (!res.ok) console.error('cron fejlede', res.status, await res.text());
    }));
  },
};
