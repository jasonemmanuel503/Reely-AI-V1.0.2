import 'dotenv/config';
import { initDatabase } from '../server/db.ts';
import { startStyleCoverBatchJob, getStyleCoverJobStatus } from '../server/styleCovers.ts';
import { assertSupabaseConfigured } from '../server/supabase.ts';

export async function generateMissingStyleCovers(opts?: {
  force?: boolean;
  autoApprove?: boolean;
}) {
  assertSupabaseConfigured({ exitOnMissing: true });
  initDatabase();

  const { state } = startStyleCoverBatchJob({
    onlyMissing: !opts?.force,
    force: Boolean(opts?.force),
    autoApprove: Boolean(opts?.autoApprove),
  });

  if (state.total === 0) {
    console.log('[gen:styles] All active styles already have approved or pending covers.');
    return;
  }

  console.log(`[gen:styles] Started cover job ${state.jobId} for ${state.total} styles...`);
  while (getStyleCoverJobStatus().running) {
    await new Promise((r) => setTimeout(r, 1500));
  }

  const finalState = getStyleCoverJobStatus();
  console.log(
    `[gen:styles] complete: total=${finalState.total}, succeeded=${finalState.succeeded}, failed=${finalState.failed}`,
  );
  if (finalState.failed > 0) {
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1]?.includes('generate-style-covers');
if (isDirectRun) {
  const force = process.argv.includes('--force');
  const autoApprove = process.argv.includes('--approve');
  void generateMissingStyleCovers({ force, autoApprove }).catch((err) => {
    console.error('[gen:styles] fatal error:', err);
    process.exit(1);
  });
}
