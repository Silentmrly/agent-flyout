import { collectCodexSnapshot } from '../dist/main/main/collectors/codex.js';
import { collectAntigravitySnapshot } from '../dist/main/main/collectors/antigravity.js';
import { collectClaudeSnapshot } from '../dist/main/main/collectors/claude.js';
import { collectDshSnapshot } from '../dist/main/main/collectors/dsh.js';
import { readWindowsSystemProxy } from '../dist/main/main/net/proxy.js';

async function main() {
  const proxy = await readWindowsSystemProxy();
  const [codex, agy, claude] = await Promise.all([
    collectCodexSnapshot(),
    collectAntigravitySnapshot(),
    collectClaudeSnapshot({ skipRemoteQuota: true })
  ]);
  const dsh = collectDshSnapshot({ enabled: true });

  console.log(
    JSON.stringify(
      {
        proxy,
        codex: {
          plan: codex.snapshot.planLabel,
          bottleneck: codex.snapshot.bottleneckPercent,
          source: codex.snapshot.dataSource,
          windows: codex.snapshot.windows.length,
          todayTokens: codex.snapshot.todayStats.totalTokens
        },
        antigravity: {
          plan: agy.snapshot.planLabel,
          bottleneck: agy.snapshot.bottleneckPercent,
          source: agy.snapshot.dataSource,
          windows: agy.snapshot.windows.length,
          sessions: agy.sessions.length,
          todayTokens: agy.snapshot.todayStats.totalTokens,
          sevenDayTokens: agy.snapshot.sevenDayTotalTokens
        },
        claude: {
          plan: claude.snapshot.planLabel,
          bottleneck: claude.snapshot.bottleneckPercent,
          source: claude.snapshot.dataSource,
          sevenDayTokens: claude.snapshot.sevenDayTotalTokens
        },
        dsh: {
          balanceCny: dsh.balanceCny,
          bottleneck: dsh.bottleneckPercent
        }
      },
      null,
      2
    )
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
