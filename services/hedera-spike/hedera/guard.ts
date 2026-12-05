// Shared guard: every script that WRITES to Hedera or spends funds must call this first.
export function requireLive(): { operatorId: string; operatorKey: string } {
  if (process.env.CONFIRM_LIVE !== 'yes') {
    console.error('Refusing to run: set CONFIRM_LIVE=yes to allow a live (state-changing) action.');
    process.exit(1);
  }
  const operatorId = process.env.HEDERA_OPERATOR_ID;
  const operatorKey = process.env.HEDERA_OPERATOR_KEY;
  if (!operatorId || !operatorKey) {
    console.error('HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY must be set in the environment.');
    process.exit(1);
  }
  return { operatorId, operatorKey };
}
