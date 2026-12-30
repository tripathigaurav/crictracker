#!/usr/bin/env node
// Fills the LOCAL dev server with demo matches using the roster already in it.
// Deletes existing local matches first. Always targets localhost, never production.
// Run: npm run dev:local   then   npm run seed:demo

const API = `http://localhost:${Number(process.env.PORT) || 8788}/api`;
let token = '';

async function post(action, body = {}, asOrganizer = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (asOrganizer && token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API, { method: 'POST', headers, body: JSON.stringify({ action, ...body }) });
  const data = await res.json();
  if (data.error) throw new Error(`${action}: ${data.error}`);
  return data;
}
const get = async (qs) => (await fetch(`${API}?${qs}`)).json();

function daysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

token = (await post('adminLogin', {
  username: process.env.ADMIN_USER || 'durga',
  password: process.env.ADMIN_PASSWORD || 'petals'
})).token;

for (const m of (await get('action=matches')).matches) await post('deleteMatch', { matchId: m.matchId });

const names = (await get('action=players')).players.map(p => p.name).sort();
if (names.length < 14) throw new Error(`Need at least 14 roster players, found ${names.length}`);

async function match({ ago, count, from = 0, cost, color = '', confirmed = 0, claimed = 0, rejected = 0, raiseTo = 0 }) {
  const { matchId } = await post('createMatch', {
    date: daysAgo(ago), payTo: names[0], payToUPI: '9876543210', accentColor: color
  });
  const squad = Array.from({ length: Math.min(count, names.length) }, (_, i) => names[(from + i) % names.length]);
  await post('checkInBatch', { matchId, playerNames: squad });
  if (cost) await post('lockMatch', { matchId, totalCost: cost });
  let i = 0;
  for (let n = 0; n < confirmed; n++) await post('verifyPaid', { matchId, playerName: squad[i++] });
  for (let n = 0; n < claimed; n++) await post('claimPaid', { matchId, playerName: squad[i++], note: n % 2 ? '' : `GPay ${4100 + n}` }, false);
  for (let n = 0; n < rejected; n++) {
    await post('claimPaid', { matchId, playerName: squad[i] }, false);
    await post('rejectClaim', { matchId, playerName: squad[i++], note: 'Not received in bank' });
  }
  // Raising the cost after payments leaves the confirmed players part-paid
  if (raiseTo) await post('lockMatch', { matchId, totalCost: raiseTo });
  return matchId;
}

const ids = {
  checkinOnly: await match({ ago: 0, count: 9, from: 3 }),
  collecting: await match({ ago: 4, count: 14, cost: 4200, confirmed: 5, claimed: 3, rejected: 1, color: 'blue' }),
  partPaid: await match({ ago: 11, count: 12, from: 5, cost: 3600, confirmed: 4, raiseTo: 4200, color: 'orange' }),
  settled: await match({ ago: 18, count: 11, from: 2, cost: 3300, confirmed: 11 }),
  nobodyPaid: await match({ ago: 25, count: 13, from: 7, cost: 3900, color: 'purple' })
};
console.log(JSON.stringify(ids));
