import { useEffect, useState } from 'react';
import { PROOFS } from './domain';
import { useBatchProof } from './hooks/useBatchProof';
import { ProofCard } from './components/ProofCard';
import { RecordTable } from './components/RecordTable';
import { TelemetryPanel } from './components/TelemetryPanel';
import { OverwidthBatch } from './components/OverwidthBatch';

/**
 * 轻量哈希路由：
 *   #/overwidth  → 120 牌窄板 24px 超宽名单（本题新增制版功能，独立测量计数）
 *   其余（默认 /）→ 三块牌批次校样签认台（既有主任务，verify.mjs 场景不变）
 * 不引入路由依赖；两个视图互不复用测量路径，保证窄板检查的 measureText 计数干净。
 */
function useHashRoute(): string {
  const [hash, setHash] = useState<string>(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

export default function App() {
  const hash = useHashRoute();
  if (hash.startsWith('#/overwidth')) {
    return <OverwidthBatch />;
  }
  return <ProofReviewApp />;
}

function ProofReviewApp() {
  const {
    cards,
    records,
    telemetrySnapshot,
    signedIds,
    complete,
    totalGlyphBytes,
    totalGlyphRequests,
    sign,
    retry,
    resetAll,
  } = useBatchProof();

  const signedCount = PROOFS.filter((p) => signedIds.has(p.id)).length;

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <h1>车站导向牌批次校样台</h1>
          <p className="subtitle">
            印制班批次 <strong>BATCH-197</strong> · P01 A 版入口 · P02 B 版换乘通道 · P03 B 版服务柜台
          </p>
          <a className="overwidth-nav-link" href="#/overwidth" data-nav-overwidth="true">
            进入窄板 120 牌 · 24px 超宽名单（制版） →
          </a>
        </div>
        <div className={`batch-progress ${complete ? 'is-complete' : ''}`}>
          <output id="complete" data-complete={complete ? 'true' : 'false'} aria-live="polite">
            {complete ? '整批已签齐（3/3）' : `待签（${signedCount}/3）`}
          </output>
          <button type="button" className="reset-btn" data-reset="true" onClick={resetAll} title="清空本机签认记录并重新核验">
            重置本批
          </button>
        </div>
      </header>

      <section className="notice" aria-label="校样规则">
        <p>
          每块牌按<strong>本区到货记录</strong>与<strong>本版次字形子集</strong>独立核验：
          到货记录 <code>active=false</code> 或正确版次符号未实际画出时，签认按钮保持禁用；
          已签认的牌不受其他牌缺料影响；三块全部签认后整批方为完成，记录持久化于本机，关页重开可查。
        </p>
      </section>

      <section className="proof-grid" aria-label="三块导向牌校样">
        {PROOFS.map((p) => (
          <ProofCard
            key={p.id}
            proof={p}
            card={cards[p.id]}
            record={records.find((r) => r.id === p.id)}
            onSign={sign}
            onRetry={retry}
          />
        ))}
      </section>

      <RecordTable records={records} />
      <TelemetryPanel telemetry={telemetrySnapshot} totalBytes={totalGlyphBytes} totalRequests={totalGlyphRequests} />

      <footer className="app-footer">
        <p>
          核验条件：720×640 空缓存 Chromium · CPU 4× 降速 · 下载 300 KiB/s · 往返 100 ms ·
          B 版字形服务端额外延时 300 ms。站码与中阿对照文案使用系统字体，到货前后始终完整可读；
          符号槽按字宽表在首帧预留（A 成对 36px、B 成对 60px @40px），站码横向位移 ≤ 4 CSS px。
        </p>
      </footer>
    </main>
  );
}
