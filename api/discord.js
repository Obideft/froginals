'use strict';
const crypto = require('crypto');
const {
  send, session, cookies, unpack, setCookie, clearCookie, pack,
  isSolanaPublicKey, verifyWalletSignature, heliusFindAsset, supabase, grantRole, discordConfig
} = require('../lib/discord-auth');
const welcomeHandler = require('../lib/welcome');

function imageOf(asset) {
  const candidates = [asset?.content?.links?.image, ...(Array.isArray(asset?.content?.files) ? asset.content.files.map(f => f?.uri) : [])];
  for (const value of candidates) {
    try { const url = new URL(value); if (url.protocol === 'https:') return url.href; } catch {}
  }
  return null;
}


async function discordStart(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
  try {
    const id = process.env.DISCORD_CLIENT_ID;
    const redirect = process.env.DISCORD_REDIRECT_URI;
    const missing = [];
    if (!id) missing.push('DISCORD_CLIENT_ID');
    if (!redirect) missing.push('DISCORD_REDIRECT_URI');
    if (missing.length) return send(res, 503, { success: false, error: 'Missing Preview runtime environment variable(s): ' + missing.join(', ') + '. Check Vercel Environment Variables for the feature branch and redeploy.' });
    const state = crypto.randomBytes(32).toString('base64url');
    setCookie(res, 'froginal_discord_oauth_state', pack({ state, exp: Date.now() + 10 * 60 * 1000 }), 600);
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', id);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirect);
    url.searchParams.set('scope', 'identify');
    url.searchParams.set('state', state);
    return res.redirect(302, url.toString());
  } catch (error) {
    console.error('Discord OAuth start:', error.message);
    return send(res, 503, { success: false, error: 'Discord sign-in is not configured. Please contact the site administrator.' });
  }
}

async function discordCallback(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
  const base = '/froginalarmy.html';
  try {
    const q = req.query || {};
    const saved = unpack(cookies(req).froginal_discord_oauth_state);
    clearCookie(res, 'froginal_discord_oauth_state');
    if (q.error || !q.code || !q.state || !saved || saved.state !== q.state) {
      return res.redirect(302, base + '?discord_error=oauth_cancelled#join-army');
    }
    const cfg = discordConfig();
    const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: new URLSearchParams({
        client_id: cfg.DISCORD_CLIENT_ID,
        client_secret: cfg.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code: String(q.code),
        redirect_uri: cfg.DISCORD_REDIRECT_URI
      }),
      signal: AbortSignal.timeout(12000)
    });
    const token = await tokenRes.json();
    if (!tokenRes.ok || !token.access_token) throw new Error('Discord OAuth token exchange failed.');
    const userRes = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: 'Bearer ' + token.access_token, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    });
    const user = await userRes.json();
    if (!userRes.ok || !/^[0-9]{17,20}$/.test(String(user.id || ''))) throw new Error('Discord identity lookup failed.');
    setCookie(res, 'froginal_discord_session', pack({
      discordUserId: String(user.id),
      username: String(user.global_name || user.username || 'Discord member').slice(0, 100),
      exp: Date.now() + 8 * 60 * 60 * 1000
    }), 8 * 60 * 60);
    return res.redirect(302, base + '?discord_connected=1#join-army');
  } catch (error) {
    console.error('Discord OAuth callback:', error.message);
    return res.redirect(302, base + '?discord_error=setup#join-army');
  }
}


const YOUTUBE_PLAYLISTS = new Set(['PLZ5wEP2iGJ4I', 'PLMfx2xirAzF8']);
function collectPlaylistVideos(node, videos, seen) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) collectPlaylistVideos(item, videos, seen); return; }
  const v = node.playlistVideoRenderer || node.playlistPanelVideoRenderer;
  if (v) {
    const id = v.videoId;
    if (id && !seen.has(id)) {
      seen.add(id);
      const runs = v.title && v.title.runs;
      const title = runs ? runs.map(x => x.text || '').join('') : (v.title && v.title.simpleText) || 'FROGINALS video';
      const thumbs = v.thumbnail && v.thumbnail.thumbnails || v.videoThumbnail && v.videoThumbnail.thumbnails || [];
      videos.push({ id, title, thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg' });
    }
  }
  for (const value of Object.values(node)) collectPlaylistVideos(value, videos, seen);
}
function findPlaylistContinuation(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const item of node) { const found = findPlaylistContinuation(item); if (found) return found; } return null; }
  if (node.continuationItemRenderer) {
    const token = node.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token;
    if (token) return token;
  }
  if (node.nextContinuationData?.continuation) return node.nextContinuationData.continuation;
  if (node.reloadContinuationData?.continuation) return node.reloadContinuationData.continuation;
  for (const value of Object.values(node)) { const found = findPlaylistContinuation(value); if (found) return found; }
  return null;
}
function decodeXml(value) {
  return String(value || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function collectPlaylistRss(xml, videos, seen) {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  for (const entry of entries) {
    const idMatch = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
    if (!idMatch) continue;
    const id = idMatch[1].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    videos.push({ id, title: decodeXml(titleMatch?.[1] || 'FROGINALS video'), thumbnail: 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg' });
  }
}
function parseInitialYouTubeData(html) {
  const marker = 'var ytInitialData = ';
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const jsonStart = start + marker.length;
  const end = html.indexOf(';</script>', jsonStart);
  if (end < 0) return null;
  try { return JSON.parse(html.slice(jsonStart, end)); } catch { return null; }
}
async function youtubePlaylist(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { error: 'Method not allowed.' }); }
  const playlistId = String(req.query?.playlistId || '');
  if (!YOUTUBE_PLAYLISTS.has(playlistId)) return send(res, 400, { error: 'Unsupported playlist.' });

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    return send(res, 503, { error: 'YouTube playlist service is not configured. Add YOUTUBE_API_KEY to Vercel and redeploy.' });
  }

  try {
    const videos = [];
    const seen = new Set();
    let pageToken = '';
    let pageCount = 0;
    let totalResults = 0;

    // YouTube returns at most 50 playlist items per page. Follow every nextPageToken
    // so the carousel receives the full public playlist rather than only page one.
    do {
      const params = new URLSearchParams({
        part: 'snippet,contentDetails',
        playlistId,
        maxResults: '50',
        key: apiKey
      });
      if (pageToken) params.set('pageToken', pageToken);

      const response = await fetch('https://youtube.googleapis.com/youtube/v3/playlistItems?' + params.toString(), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(12000)
      });
      const payload = await response.json();
      if (!response.ok) {
        const reason = payload?.error?.errors?.[0]?.reason || payload?.error?.status || 'youtube_api_error';
        const message = payload?.error?.message || 'YouTube Data API request failed.';
        console.error('YouTube Data API playlist error:', response.status, reason, message);
        return send(res, response.status === 403 ? 502 : 502, {
          error: 'YouTube could not return this playlist.',
          detail: reason === 'quotaExceeded' ? 'The YouTube Data API daily quota has been reached.' :
            reason === 'keyInvalid' ? 'The YouTube API key is invalid.' :
            reason === 'accessNotConfigured' ? 'YouTube Data API v3 is not enabled for this Google Cloud project.' :
            message
        });
      }

      totalResults = Number(payload?.pageInfo?.totalResults || totalResults);
      for (const item of (Array.isArray(payload?.items) ? payload.items : [])) {
        const id = item?.contentDetails?.videoId || item?.snippet?.resourceId?.videoId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const snippet = item.snippet || {};
        const thumbs = snippet.thumbnails || {};
        const thumbnail = thumbs.maxres?.url || thumbs.standard?.url || thumbs.high?.url ||
          thumbs.medium?.url || thumbs.default?.url || ('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg');
        videos.push({
          id,
          title: snippet.title || 'FROGINALS video',
          thumbnail
        });
      }

      pageToken = payload?.nextPageToken || '';
      pageCount += 1;
      // Guard against a broken pagination token loop without silently claiming completeness.
      if (pageCount >= 100 && pageToken) break;
    } while (pageToken);

    if (!videos.length) {
      return send(res, 404, { error: 'No playable videos were found in this playlist. Check that it is public and contains videos.' });
    }

    const complete = !pageToken;
    res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=3600');
    return send(res, 200, {
      playlistId,
      videos,
      complete,
      count: videos.length,
      totalResults,
      pagesFetched: pageCount
    });
  } catch (error) {
    console.error('YouTube Data API playlist fetch:', error.message);
    return send(res, 502, {
      error: 'Unable to load this YouTube playlist right now.',
      detail: error.name === 'TimeoutError' ? 'The YouTube playlist request timed out.' : error.message
    });
  }
}


async function communityNftAssignments(members) {
  const apiKey = process.env.HELIUS_API_KEY;
  const collection = process.env.FROGINAL_COLLECTION_ADDRESS || 'DEADY34TucemEebp6PJwmggAGDUmpSMoS4CcESKNBPRh';
  if (!apiKey || !Array.isArray(members) || !members.length) return {};
  const table = 'froginalarmy_community_nft_assignments';
  let existing;
  try {
    existing = await supabase(table + '?select=discord_user_id,nft_mint,nft_name,nft_image_url', 'GET');
  } catch (error) {
    console.error('Community NFT assignment Supabase read failed:', error.message, error.cause?.code || '');
    throw new Error('Supabase assignment read failed: ' + error.message);
  }
  const byUser = new Map((Array.isArray(existing) ? existing : []).map(row => [String(row.discord_user_id), row]));
  const used = new Set((Array.isArray(existing) ? existing : []).map(row => String(row.nft_mint)));
  let response;
  try {
    response = await fetch('https://mainnet.helius-rpc.com/?api-key=' + encodeURIComponent(apiKey), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 'froginals-community-nft-map', method: 'getAssetsByGroup',
      params: { groupKey: 'collection', groupValue: collection, page: 1, limit: 1000,
        options: { showCollectionMetadata: true } }
    }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    console.error('Community NFT assignment Helius fetch failed:', error.message, error.cause?.code || '');
    throw new Error('Helius collection request failed: ' + error.message);
  }
  if (!response.ok) {
    console.error('Community NFT assignment Helius HTTP error:', response.status);
    throw new Error('Helius collection lookup failed (' + response.status + ').');
  }
  let payload;
  try { payload = await response.json(); }
  catch (error) {
    console.error('Community NFT assignment Helius JSON parse failed:', error.message);
    throw new Error('Helius returned invalid JSON.');
  }
  if (payload.error || !payload.result || !Array.isArray(payload.result.items)) throw new Error('Helius returned an unexpected collection response.');
  const assets = payload.result.items.filter(asset =>
    asset && asset.burnt !== true && typeof asset.id === 'string' &&
    Array.isArray(asset.grouping) && asset.grouping.some(group =>
      group && group.group_key === 'collection' && group.group_value === collection && group.verified === true
    )
  ).map(asset => {
    const candidates = [asset.content?.links?.image, ...(Array.isArray(asset.content?.files) ? asset.content.files.map(file => file?.uri) : [])];
    const image = candidates.find(value => { try { return new URL(value).protocol === 'https:'; } catch { return false; } }) || null;
    return {
      nft_mint: asset.id,
      nft_name: String(asset.content?.metadata?.name || 'FROGINAL DOGS').slice(0, 160),
      nft_image_url: image
    };
  }).filter(asset => asset.nft_image_url);
  if (!assets.length) return Object.fromEntries(byUser);
  const pool = assets.filter(asset => !used.has(asset.nft_mint));
  // Shuffle only the unassigned pool. Existing member-to-NFT links never move.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  for (const member of members) {
    const discordId = String(member.id || '');
    if (!/^[0-9]{17,20}$/.test(discordId) || byUser.has(discordId) || !pool.length) continue;
    const asset = pool.shift();
    try {
      await supabase(table + '?on_conflict=discord_user_id', 'POST', {
        discord_user_id: discordId,
        nft_mint: asset.nft_mint,
        nft_name: asset.nft_name,
        nft_image_url: asset.nft_image_url
      });
      byUser.set(discordId, asset);
      used.add(asset.nft_mint);
    } catch (error) {
      // A concurrent request may have claimed this NFT. Keep it unassigned here;
      // the next refresh will read the winning row and retry with the remaining pool.
      console.error('Community NFT assignment Supabase write failed:', error.message, error.status || '', error.cause?.code || '');
    }
  }
  return Object.fromEntries(byUser);
}

async function discordMembers(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
  const token = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  const holderRoleId = process.env.DISCORD_HOLDER_ROLE_ID;
  if (!token || !/^\d{17,20}$/.test(String(guildId || ''))) return send(res, 503, { success: false, error: 'Discord member directory is not configured.' });
  try {
    const members = [];
    let after = '0';
    let pages = 0;
    let complete = false;
    while (pages < 20) {
      const endpoint = 'https://discord.com/api/v10/guilds/' + encodeURIComponent(guildId) + '/members?limit=1000&after=' + encodeURIComponent(after);
      const response = await fetch(endpoint, { headers: { Authorization: 'Bot ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (!response.ok) {
        const detail = await response.text();
        if (response.status === 401 || response.status === 403) {
          try {
            const headers = { Authorization: 'Bot ' + token, Accept: 'application/json' };
            const [identityResponse, guildResponse] = await Promise.all([
              fetch('https://discord.com/api/v10/users/@me', { headers, signal: AbortSignal.timeout(8000) }),
              fetch('https://discord.com/api/v10/guilds/' + encodeURIComponent(guildId), { headers, signal: AbortSignal.timeout(8000) })
            ]);
            const identity = identityResponse.ok ? await identityResponse.json() : null;
            const guild = guildResponse.ok ? await guildResponse.json() : null;
            console.error('Discord member access diagnostic:', JSON.stringify({
              botIdentityStatus: identityResponse.status,
              botUsername: identity?.username || null,
              botId: identity?.id || null,
              configuredGuildId: guildId,
              guildAccessStatus: guildResponse.status,
              guildName: guild?.name || null,
              memberListStatus: response.status,
              memberListError: detail.slice(0, 200)
            }));
          } catch (diagnosticError) {
            console.error('Discord member access diagnostic failed:', diagnosticError.message);
          }
        } else {
          console.error('Discord member directory:', response.status, detail.slice(0, 300));
        }
        if (response.status === 401 || response.status === 403) return send(res, 502, { success: false, error: 'Discord denied member-list access. Check the bot token and enable Server Members Intent in the Discord Developer Portal.' });
        return send(res, 502, { success: false, error: 'Discord could not return the server member list. Please try again shortly.' });
      }
      const batch = await response.json();
      if (!Array.isArray(batch)) throw new Error('Unexpected Discord member response.');
      for (const entry of batch) {
        const user = entry && entry.user;
        if (!user || user.bot || !/^[0-9]{17,20}$/.test(String(user.id || ''))) continue;
        const avatar = user.avatar ? 'https://cdn.discordapp.com/avatars/' + user.id + '/' + user.avatar + '.png?size=96' : 'https://cdn.discordapp.com/embed/avatars/' + (Number(BigInt(user.id) >> 22n) % 6n).toString() + '.png';
        members.push({ id: String(user.id), username: String(user.username || 'Discord member').slice(0, 100), display_name: String(entry.nick || user.global_name || user.username || 'Discord member').slice(0, 100), avatar, is_holder: !!holderRoleId && Array.isArray(entry.roles) && entry.roles.includes(holderRoleId) });
      }
      pages += 1;
      if (batch.length < 1000) { complete = true; break; }
      after = String(batch[batch.length - 1].user.id);
    }
    members.sort((a, b) => a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' }));
    try {
      const assignments = await communityNftAssignments(members);
      for (const member of members) {
        const assigned = assignments[String(member.id)];
        if (assigned) member.community_nft = assigned;
      }
    } catch (assignmentError) {
      // Keep the Discord directory available while the optional assignment table
      // is being installed or if the collection index is temporarily unavailable.
      console.error('Community NFT assignments unavailable:', assignmentError.message);
    }
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return send(res, 200, { success: true, count: members.length, complete, members });
  } catch (error) {
    console.error('Discord member directory error:', error.message);
    return send(res, 502, { success: false, error: 'The Discord member directory is temporarily unavailable.' });
  }
}

module.exports = async function handler(req, res) {
  if (String(req.query?.action || '') === 'youtube-playlist') return youtubePlaylist(req, res);
  if (String(req.query?.action || '') === 'members') return discordMembers(req, res);
  const action = String(req.query?.action || '');
  if (action === 'start') return discordStart(req, res);
  if (action === 'callback') return discordCallback(req, res);
  if (action === 'welcome-challenge' || action === 'welcome-claim') return welcomeHandler(req, res, action);
  if (action === 'status') {
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
    const current = session(req);
    if (!current) return send(res, 200, { success: true, connected: false });
    try {
      const rows = await supabase('froginalarmy_discord_links?select=wallet_address,nft_name,discord_user_id&discord_user_id=eq.' + encodeURIComponent(current.discordUserId) + '&limit=1', 'GET');
      const row = Array.isArray(rows) ? rows[0] : null;
      return send(res, 200, { success: true, connected: true, username: current.username || 'Discord member', verified: !!row, wallet_address: row?.wallet_address || null, nft_name: row?.nft_name || null });
    } catch (error) {
      console.error('Discord status:', error.message);
      return send(res, 503, { success: false, error: 'Could not load Discord verification status. Run the Supabase migration and try again.' });
    }
  }

  if (action === 'logout') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
    clearCookie(res, 'froginal_discord_session');
    clearCookie(res, 'froginal_wallet_challenge');
    return send(res, 200, { success: true });
  }

  if (action === 'challenge') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
    const current = session(req);
    if (!current) return send(res, 401, { success: false, error: 'Connect Discord first.' });
    const wallet = typeof req.body?.wallet_address === 'string' ? req.body.wallet_address.trim() : '';
    if (!isSolanaPublicKey(wallet)) return send(res, 400, { success: false, error: 'Enter a valid Solana wallet address.' });
    try {
      const linked = await supabase('froginalarmy_discord_links?select=discord_user_id,wallet_address&or=(discord_user_id.eq.' + encodeURIComponent(current.discordUserId) + ',wallet_address.eq.' + encodeURIComponent(wallet) + ')', 'GET');
      if (Array.isArray(linked) && linked.some(row => row.discord_user_id !== current.discordUserId || row.wallet_address !== wallet))
        return send(res, 409, { success: false, error: 'This Discord account or wallet is already linked to a different member. Contact an administrator if you need help.' });
      const nonce = crypto.randomBytes(24).toString('base64url');
      const issued = Date.now();
      const message = [
        'FROGINALS ARMY — DISCORD HOLDER VERIFICATION', '',
        'Discord user ID: ' + current.discordUserId,
        'Solana wallet: ' + wallet,
        'Nonce: ' + nonce,
        'Issued at: ' + new Date(issued).toISOString(),
        'Expires at: ' + new Date(issued + 5 * 60 * 1000).toISOString(),
        'Purpose: Prove wallet control and verify current FROGINAL DOGS ownership.'
      ].join('\n');
      setCookie(res, 'froginal_wallet_challenge', pack({ discordUserId: current.discordUserId, wallet, nonce, message, exp: issued + 5 * 60 * 1000 }), 300);
      return send(res, 200, { success: true, wallet, message, expires_in: 300 });
    } catch (error) {
      console.error('Wallet challenge:', error.message);
      return send(res, 503, { success: false, error: 'Could not prepare verification. Please try again.' });
    }
  }

  if (action === 'verify') {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { success: false, error: 'Method not allowed.' }); }
    const current = session(req);
    if (!current) return send(res, 401, { success: false, error: 'Your Discord session expired. Connect Discord again.' });
    const wallet = typeof req.body?.wallet_address === 'string' ? req.body.wallet_address.trim() : '';
    const signature = typeof req.body?.signature === 'string' ? req.body.signature : '';
    const challenge = unpack(cookies(req).froginal_wallet_challenge);
    clearCookie(res, 'froginal_wallet_challenge');
    if (!challenge || challenge.discordUserId !== current.discordUserId || challenge.wallet !== wallet || typeof challenge.message !== 'string')
      return send(res, 400, { success: false, error: 'Verification request expired or changed. Start verification again.' });
    if (!verifyWalletSignature(wallet, challenge.message, signature))
      return send(res, 403, { success: false, error: 'Wallet signature could not be verified. No role was assigned.' });
    try {
      const existing = await supabase('froginalarmy_discord_links?select=discord_user_id,wallet_address&or=(discord_user_id.eq.' + encodeURIComponent(current.discordUserId) + ',wallet_address.eq.' + encodeURIComponent(wallet) + ')', 'GET');
      if (Array.isArray(existing) && existing.some(row => row.discord_user_id !== current.discordUserId || row.wallet_address !== wallet))
        return send(res, 409, { success: false, error: 'This Discord account or wallet is already linked to a different member. Contact an administrator.' });
      const asset = await heliusFindAsset(wallet);
      if (!asset) return send(res, 403, { success: false, error: 'No currently owned NFT from the official verified FROGINAL DOGS collection was found. No Discord role was assigned.' });
      const now = new Date().toISOString();
      const record = {
        discord_user_id: current.discordUserId,
        wallet_address: wallet,
        nft_mint: asset.id,
        nft_name: String(asset.content?.metadata?.name || asset.content?.metadata?.symbol || 'FROGINAL DOGS').slice(0, 160),
        nft_image_url: imageOf(asset),
        verified_at: now,
        last_checked_at: now
      };
      await supabase('froginalarmy_discord_links?on_conflict=discord_user_id', 'POST', record);
      try {
        await grantRole(current.discordUserId);
      } catch (error) {
        console.error('Discord role assignment failed:', error.message, error.discordStatus || '');
        if (error.discordStatus === 404) return send(res, 502, { success: false, error: 'NFT verified, but the Discord role could not be assigned. Make sure you joined the FROGINALS server and the bot is still in it, then try again.' });
        return send(res, 502, { success: false, error: 'NFT verified, but Discord could not assign the holder role. Check the bot permissions and role order, then retry verification.' });
      }
      return send(res, 200, { success: true, verified: true, username: current.username || 'Discord member', wallet_address: wallet, nft_name: record.nft_name, message: 'NFT ownership verified and the FROGINAL HOLDER role was assigned.' });
    } catch (error) {
      console.error('Discord NFT verification failed:', error.message);
      return send(res, 502, { success: false, error: 'Verification service temporarily unavailable. No successful role assignment was confirmed. Please try again.' });
    }
  }

  return send(res, 404, { success: false, error: 'Unknown Discord action.' });
};
