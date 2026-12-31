// ============================================================
// CricTracker v2 — Pure Payment Ledger & State Derivation
//
// Explicit Payment State Machine per (match, player):
//   unpaid   -> player has not paid and has no open claim
//   claimed  -> player marked "I've paid" (awaiting organizer bank check)
//   partial  -> verified_paid > 0, verified_paid < amount_owed, no open claim
//   verified -> verified_paid >= amount_owed (for amount_owed > 0)
//
// Explicit Match Lifecycle State Machine:
//   checkin    -> total_cost == 0
//   collecting -> total_cost > 0 and at least one player is not verified
//   settled    -> total_cost > 0, playerCount > 0, and every player is verified
// ============================================================

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeSplitMode(mode) {
  return String(mode || '').trim() === 'exact' ? 'exact' : 'equal';
}

export function computeEqualPerPlayer(totalCost, playerCount) {
  const total = Number(totalCost) || 0;
  const count = Number(playerCount) || 0;
  if (total <= 0 || count <= 0) return 0;
  return Math.ceil(total / count);
}

/** Players with a fixed amount pay exactly that; everyone else splits what is left. */
export function computeSharedAmount(totalCost, rows) {
  const fixed = rows.filter(r => r.is_fixed);
  const fixedSum = fixed.reduce((s, r) => s + (Number(r.amount_owed) || 0), 0);
  return computeEqualPerPlayer(round2(totalCost - fixedSum), rows.length - fixed.length);
}

/**
 * Derive a player's current balance & state from their amount_owed and
 * chronological payment_events rows for a single match.
 */
export function derivePlayerPaymentState(amountOwed, events, totalCost) {
  const owed = round2(Math.max(0, Number(amountOwed) || 0));
  const hasCost = (Number(totalCost) || 0) > 0;

  let verifiedPaid = 0;
  let openClaim = null;
  let lastRejected = null;
  let verifiedTimestamp = '';

  for (const ev of events || []) {
    const type = ev.event_type;
    const amt = round2(Number(ev.amount) || 0);
    const ts = ev.created_at || '';
    const note = ev.note || '';

    switch (type) {
      case 'claimed':
        openClaim = { amount: amt, note, timestamp: ts };
        lastRejected = null;
        break;
      case 'claim_cancelled':
        openClaim = null;
        break;
      case 'verified':
      case 'manual_paid':
        verifiedPaid = round2(verifiedPaid + amt);
        openClaim = null;
        lastRejected = null;
        verifiedTimestamp = ts;
        break;
      case 'rejected':
        openClaim = null;
        lastRejected = { note, timestamp: ts };
        break;
      case 'adjustment':
        verifiedPaid = round2(verifiedPaid + amt);
        if (verifiedPaid <= 0) {
          verifiedPaid = 0;
          verifiedTimestamp = '';
        }
        break;
      default:
        break;
    }
  }

  verifiedPaid = round2(Math.max(0, verifiedPaid));
  const due = hasCost ? round2(Math.max(0, owed - verifiedPaid)) : 0;
  const credit = hasCost ? round2(Math.max(0, verifiedPaid - owed)) : 0;

  let paymentStatus = 'unpaid';
  if (hasCost) {
    if (owed > 0 && due === 0) {
      paymentStatus = 'verified';
    } else if (openClaim && openClaim.amount > 0) {
      paymentStatus = 'claimed';
    } else if (verifiedPaid > 0 && due > 0) {
      paymentStatus = 'partial';
    } else {
      paymentStatus = 'unpaid';
    }
  }

  const isVerified = paymentStatus === 'verified';

  return {
    amountOwed: owed,
    verifiedPaid,
    due,
    credit,
    paymentStatus,
    // Backward-compatible `paid` boolean: ONLY true when bank-verified
    paid: isVerified,
    paidTimestamp: isVerified ? verifiedTimestamp : (openClaim ? openClaim.timestamp : ''),
    claimedAmount: openClaim ? openClaim.amount : 0,
    claimNote: openClaim ? openClaim.note : '',
    claimTimestamp: openClaim ? openClaim.timestamp : '',
    rejected: !!lastRejected,
    rejectedNote: lastRejected ? lastRejected.note : '',
    rejectedTimestamp: lastRejected ? lastRejected.timestamp : ''
  };
}

/**
 * Derive match lifecycle status and aggregate money totals from player states.
 */
export function deriveMatchSummary(totalCost, playerStates) {
  const cost = round2(Math.max(0, Number(totalCost) || 0));
  const players = playerStates || [];
  const playerCount = players.length;

  let paidCount = 0;      // verified count (backward-compatible name)
  let claimedCount = 0;
  let partialCount = 0;
  let unpaidCount = 0;
  let verifiedAmount = 0;
  let claimedAmount = 0;
  let dueAmount = 0;
  let creditAmount = 0;

  for (const p of players) {
    verifiedAmount = round2(verifiedAmount + (p.verifiedPaid || 0));
    dueAmount = round2(dueAmount + (p.due || 0));
    creditAmount = round2(creditAmount + (p.credit || 0));
    if (p.paymentStatus === 'verified') {
      paidCount++;
    } else if (p.paymentStatus === 'claimed') {
      claimedCount++;
      claimedAmount = round2(claimedAmount + (p.claimedAmount || p.due || 0));
    } else if (p.paymentStatus === 'partial') {
      partialCount++;
    } else {
      unpaidCount++;
    }
  }

  let status = 'checkin';
  if (cost > 0) {
    status = (playerCount > 0 && paidCount === playerCount) ? 'settled' : 'collecting';
  }

  return {
    status,
    playerCount,
    paidCount,
    claimedCount,
    partialCount,
    unpaidCount,
    paidAmount: verifiedAmount,
    verifiedAmount,
    claimedAmount,
    dueAmount,
    creditAmount
  };
}
