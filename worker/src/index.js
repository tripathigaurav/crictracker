// ============================================================
// CricTracker v2 — Cloudflare Worker Entry Point
// Supports both ?action=... (drop-in Apps Script compatible)
// and clean /api/... routes.
// ============================================================

import {
  handleGetMatches,
  handleGetMatch,
  handleGetPlayers,
  handleGetPlayerHistory,
  handleExportBackup,
  handleAdminLogin,
  handleValidateAdmin,
  handleCreateMatch,
  handleCheckIn,
  handleCheckInBatch,
  handleRemovePlayer,
  handleLockMatch,
  handleSetPlayerAmount,
  handleClaimPaid,
  handleCancelClaim,
  handleVerifyPaid,
  handleVerifyAllClaimed,
  handleGetClaims,
  handleVerifyClaims,
  handleRejectClaim,
  handleReversePayment,
  handleMarkPaid,
  handleDeleteMatch,
  handleAddPlayer,
  handleRenamePlayer,
  handleDeletePlayer,
  handleImportSnapshot
} from './handlers.js';
import { extractRequestToken } from './auth.js';

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env?.CORS_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
}

function jsonResponse(data, env, statusOverride) {
  const { _status, ...clean } = data && typeof data === 'object' ? data : { error: 'Invalid response' };
  const status = statusOverride || _status || 200;
  return new Response(JSON.stringify(clean), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env)
    }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const db = env?.DB;
    if (!db) {
      return jsonResponse({ error: 'Database binding DB is not configured' }, env, 500);
    }

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (request.method === 'GET') {
        const action = url.searchParams.get('action') || (path === '/api/export' ? 'export' : path === '/api/health' ? 'health' : '');
        let result;
        switch (action) {
          case 'health':
          case '':
            result = { ok: true, service: 'crictracker-api', apiVersion: 2 };
            break;
          case 'matches':
            result = await handleGetMatches(db);
            break;
          case 'match':
            result = await handleGetMatch(db, url.searchParams.get('id'));
            break;
          case 'players':
            result = await handleGetPlayers(db);
            break;
          case 'playerHistory':
            result = await handleGetPlayerHistory(db, url.searchParams.get('id'));
            break;
          case 'claims':
            result = await handleGetClaims(db, extractRequestToken({}, request), env);
            break;
          case 'export':
          case 'exportBackup': {
            const key = url.searchParams.get('key') || '';
            const token = extractRequestToken({ token: url.searchParams.get('token') }, request);
            result = await handleExportBackup(db, key, token, env);
            break;
          }
          default:
            result = { error: 'Unknown action: ' + action, _status: 400 };
        }
        return jsonResponse(result, env);
      }

      if (request.method === 'POST') {
        let body;
        try {
          const text = await request.text();
          if (!text) return jsonResponse({ error: 'Empty request body' }, env, 400);
          body = JSON.parse(text);
        } catch {
          return jsonResponse({ error: 'Invalid JSON request body' }, env, 400);
        }

        const action = body.action || '';
        let result;
        switch (action) {
          case 'adminLogin':
            result = await handleAdminLogin(body, env);
            break;
          case 'validateAdmin':
            result = await handleValidateAdmin(body, env);
            break;
          case 'createMatch':
            result = await handleCreateMatch(db, body, request, env);
            break;
          case 'checkIn':
            result = await handleCheckIn(db, body, request, env);
            break;
          case 'checkInBatch':
            result = await handleCheckInBatch(db, body, request, env);
            break;
          case 'removePlayer':
            result = await handleRemovePlayer(db, body, request, env);
            break;
          case 'lockMatch':
            result = await handleLockMatch(db, body, request, env);
            break;
          case 'setPlayerAmount':
            result = await handleSetPlayerAmount(db, body, request, env);
            break;
          case 'claimPaid':
            result = await handleClaimPaid(db, body);
            break;
          case 'cancelClaim':
            result = await handleCancelClaim(db, body);
            break;
          case 'verifyPaid':
            result = await handleVerifyPaid(db, body, request, env);
            break;
          case 'verifyAllClaimed':
            result = await handleVerifyAllClaimed(db, body, request, env);
            break;
          case 'verifyClaims':
            result = await handleVerifyClaims(db, body, request, env);
            break;
          case 'rejectClaim':
            result = await handleRejectClaim(db, body, request, env);
            break;
          case 'reversePayment':
            result = await handleReversePayment(db, body, request, env);
            break;
          case 'markPaid':
            result = await handleMarkPaid(db, body, request, env);
            break;
          case 'deleteMatch':
            result = await handleDeleteMatch(db, body, request, env);
            break;
          case 'addPlayer':
            result = await handleAddPlayer(db, body, request, env);
            break;
          case 'renamePlayer':
            result = await handleRenamePlayer(db, body, request, env);
            break;
          case 'deletePlayer':
            result = await handleDeletePlayer(db, body, request, env);
            break;
          case 'importSnapshot':
            result = await handleImportSnapshot(db, body, request, env);
            break;
          default:
            result = { error: 'Unknown action: ' + action, _status: 400 };
        }
        return jsonResponse(result, env);
      }

      return jsonResponse({ error: 'Method not allowed' }, env, 405);
    } catch (err) {
      return jsonResponse({ error: err?.message || 'Internal server error' }, env, 500);
    }
  }
};
