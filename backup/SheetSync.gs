// ============================================================
// CricTracker v2 — Nightly Google Sheet Backup Pull (Paste Once)
//
// SETUP (one time, never touched again):
// 1. Open your backup Google Sheet -> Extensions -> Apps Script
// 2. Paste this file, set WORKER_URL and BACKUP_KEY below
// 3. Run syncBackupFromWorker() once to authorize and test
// 4. Triggers (clock icon) -> Add Trigger -> syncBackupFromWorker
//    -> Time-driven -> Day timer -> 2am-3am -> Save
// ============================================================

const WORKER_URL = 'https://YOUR-WORKER.workers.dev';
const BACKUP_KEY = 'YOUR_BACKUP_KEY';

function syncBackupFromWorker() {
  var url = WORKER_URL.replace(/\/+$/, '') + '/api/export?key=' + encodeURIComponent(BACKUP_KEY);
  var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) {
    throw new Error('Backup export failed (HTTP ' + resp.getResponseCode() + '): ' + resp.getContentText());
  }
  var data = JSON.parse(resp.getContentText());
  if (data.error) throw new Error('Backup export error: ' + data.error);

  var ss = SpreadsheetApp.getActiveSpreadsheet();

  writeTab_(ss, 'Backup_Matches',
    ['MatchID', 'Date', 'TotalCost', 'PerPlayerCost', 'PayTo', 'PayToUPI', 'Status', 'SplitMode', 'AccentColor', 'CreatedAt'],
    (data.matches || []).map(function(m) {
      return [m.id, m.date, m.total_cost, m.per_player_cost, m.pay_to, m.pay_to_upi, m.status, m.split_mode, m.accent_color, m.created_at];
    })
  );

  writeTab_(ss, 'Backup_Payments',
    ['MatchID', 'PlayerID', 'PlayerName', 'AmountOwed', 'VerifiedPaid', 'Due', 'Status', 'Paid', 'PaidTimestamp', 'ClaimNote'],
    (data.flatPayments || []).map(function(p) {
      return [p.matchId, p.playerId, p.playerName, p.amountOwed, p.verifiedPaid, p.due, p.paymentStatus, p.paid, p.paidTimestamp, p.claimNote];
    })
  );

  writeTab_(ss, 'Backup_Ledger',
    ['EventID', 'MatchID', 'PlayerID', 'PlayerName', 'EventType', 'Amount', 'Actor', 'Note', 'CreatedAt'],
    (data.paymentEvents || []).map(function(e) {
      return [e.id, e.match_id, e.player_id, e.player_name, e.event_type, e.amount, e.actor, e.note, e.created_at];
    })
  );

  writeTab_(ss, 'Backup_Players',
    ['PlayerID', 'Name', 'CreatedAt'],
    (data.players || []).map(function(p) {
      return [p.id, p.name, p.created_at];
    })
  );

  Logger.log('Synced CricTracker backup at ' + data.exportedAt);
}

function writeTab_(ss, name, headers, rows) {
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  sheet.clearContents();
  var all = [headers].concat(rows);
  sheet.getRange(1, 1, all.length, headers.length).setValues(all);
}
