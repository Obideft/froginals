'use strict';

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  return res.status(status).json(body);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return json(res, 405, { success: false, error: 'Method not allowed.' });
  }

  const token = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  const holderRoleId = process.env.DISCORD_HOLDER_ROLE_ID;
  if (!token || !/^\\d{17,20}$/.test(String(guildId || ''))) {
    return json(res, 503, { success: false, error: 'Discord member directory is not configured.' });
  }

  try {
    const members = [];
    let after = '0';
    let pages = 0;
    let complete = false;

    // Discord returns at most 1,000 members per request. Paginate until the
    // server is exhausted, with a hard ceiling to protect serverless execution.
    while (pages < 20) {
      const endpoint = 'https://discord.com/api/v10/guilds/' +
        encodeURIComponent(guildId) + '/members?limit=1000&after=' + encodeURIComponent(after);
      const response = await fetch(endpoint, {
        headers: { Authorization: 'Bot ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) {
        const detail = await response.text();
        console.error('Discord member directory:', response.status, detail.slice(0, 300));
        if (response.status === 401 || response.status === 403) {
          return json(res, 502, { success: false, error: 'Discord denied member-list access. Check the bot token and enable Server Members Intent in the Discord Developer Portal.' });
        }
        return json(res, 502, { success: false, error: 'Discord could not return the server member list. Please try again shortly.' });
      }

      const batch = await response.json();
      if (!Array.isArray(batch)) throw new Error('Unexpected Discord member response.');
      for (const entry of batch) {
        const user = entry && entry.user;
        if (!user || user.bot || !/^\\d{17,20}$/.test(String(user.id || ''))) continue;
        const avatar = user.avatar
          ? 'https://cdn.discordapp.com/avatars/' + user.id + '/' + user.avatar + '.png?size=96'
          : 'https://cdn.discordapp.com/embed/avatars/' + (Number(BigInt(user.id) >> 22n) % 6n).toString() + '.png';
        members.push({
          id: String(user.id),
          username: String(user.username || 'Discord member').slice(0, 100),
          display_name: String(entry.nick || user.global_name || user.username || 'Discord member').slice(0, 100),
          avatar,
          is_holder: !!holderRoleId && Array.isArray(entry.roles) && entry.roles.includes(holderRoleId)
        });
      }
      pages += 1;
      if (batch.length < 1000) { complete = true; break; }
      after = String(batch[batch.length - 1].user.id);
    }

    members.sort((a, b) => a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' }));
    return json(res, 200, { success: true, count: members.length, complete, members });
  } catch (error) {
    console.error('Discord member directory error:', error.message);
    return json(res, 502, { success: false, error: 'The Discord member directory is temporarily unavailable.' });
  }
};
