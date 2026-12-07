// Which queues an outbox event goes to. A wrong route here is silent: the
// event is marked relayed and its reader never hears of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MATCHING_EVENTS } from '@ursainyk/matching';
import { queuesFor } from '../src/outbox-relay';

test('documents go to the parser only', () => {
  assert.deepEqual(queuesFor('document.uploaded'), ['parser']);
});

test('requirement events go to the matcher only: nobody is notified of them', () => {
  for (const e of ['requirement.created', 'requirement.updated', 'requirement.closed', 'requirement.reopened'])
    assert.deepEqual(queuesFor(e), ['matching']);
});

test('events with two readers reach both', () => {
  for (const e of ['candidate.approved', 'placement.joined', 'verification.completed', 'verification.corrected'])
    assert.deepEqual(queuesFor(e), ['notifications', 'matching']);
});

test('everything else is a notification, as before', () => {
  for (const e of ['user.invited', 'candidate.submitted', 'candidate.rejected', 'credit_note.issued', 'billing.run_completed', 'verification.reminder', 'retention.winback', 'audit.chain_checked', 'something.new'])
    assert.deepEqual(queuesFor(e), ['notifications']);
});

test('every event the matcher reads is routed to it', () => {
  for (const e of MATCHING_EVENTS) assert.ok(queuesFor(e).includes('matching'), e);
});
