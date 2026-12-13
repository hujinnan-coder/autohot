// 漂移复核（临时页，2026-12-13，复核结束后删除）：12-12 晚的批量重评分脚本绕过管线直接写分析、
// 不重投影，49 条门槛边缘稿的投影一直挂在精选上；重结算已把它们收敛撤出。这里给站长逐条扫：
// 「恢复精选」走既有的人工改选 override（版本保护、审计、重投影，天然压过后续结算），可选同时手填分数。
import { SITE } from "@aihot/site";
import { useState } from "react";
import { Link } from "react-router";
import type { Route } from "./+types/review-drift";
import type { AdminContentChain } from "@aihot/contracts/admin";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { AdminPage, Badge, Button, Input } from "../../features/admin/ui";

// [articleId, 批量重评分前的旧分, 批量重评分后的新分]，按新分从高到低。
const DRIFT: Array<[id: string, before: number, after: number]> = [
['a9eaujjqbnwrbibgsnwq6vrfd', 42, 42],
  ['h6j2yeb6u5ax0fjz4jea90ttj', 42, 42],
  ['x4n2p55n0ii2rv00sjgm6tni1', 42, 42],
  ['llgsc39nutvrfbsm67vyfh26u', 42, 42],
  ['mcgzgvwma93qclkq88mzpfjqr', 42, 42],
  ['p3qxeh2gzqs3n94twg1k0k00a', 42, 42],
  ['u0p0jtdi1mcdwotsdgu80al8a', 42, 42],
  ['sdiajylnyhxntl9uj1qe6h6m5', 42, 42],
  ['viz93kl8vpl0woxbtkujekuqx', 40, 42],
  ['tjkrfcusla4xu1jmgmfkwyi1s', 40, 42],
  ['vau74b0y6dsr34xyd9ino9pt0', 40, 42],
  ['z5xtg6iv4i9w3fy3x382cfges', 40, 42],
  ['cuv0tvwgkqiey4lz1uiwm6gha', 40, 42],
  ['czxu9d7ytite5qefh9bq2tkqw', 37, 42],
  ['ravxwdl7uu99gqctnoo6uldyh', 36, 42],
  ['x4o2695g7n8eiqe3wculu749o', 36, 42],
  ['t3q2iwyfmeuzsytozykacqjpv', 30, 42],
  ['t4cmbxa5xfqis37o0st0ma517', 50, 40],
  ['irimpmjacx9aicfx56jtzlsrd', 42, 40],
  ['lir5qbkuimlcclhak965a0q6b', 40, 40],
  ['wq905bib2ojg7tqbnc70rgomi', 40, 40],
  ['ugxd2f9d44jlnl30clgyam079', 40, 40],
  ['fvnmq0s9qvnh4s84q759xpysg', 38, 40],
  ['y8qneyuzzyplhf4sqqfhaq7xe', 40, 38],
  ['ri5lmhv6gexly2xo71ukfw53n', 38, 38],
  ['vxndhjvofi3xdqel48bpt9jqa', 38, 38],
  ['rzckuraka1j4e1wetj7optc6c', 38, 38],
  ['z9pll2hpmy932zdyggq733ysj', 38, 38],
  ['vv0zz0esw3n4uehrqxkdeq30m', 35, 38],
  ['fib79qrk37utzg0z5p1ar0uom', 36, 37],
  ['cuhhai0paphhwv86s9krjq1cv', 34, 36],
  ['id68ahy923ht705bqbxtmtxsw', 38, 34],
  ['mh44kuknyqjyc2pi2xm4kfh7p', 40, 30],
  ['v09qiaz6crdq2ww1wuhoggv17', 40, 26],
  ['d89k49drnklkli5g6s0v91y8p', 20, 26],
  ['igm86ngqoskrqrxmpo93via0a', 32, 22],
  ['yhkvpfill6jslgotb7a0qmdiq', 22, 22],
  ['eaxur6fektbuk0kuem0l7vx4g', 22, 22],
  ['cuvlwwubttdi3i71hgehjc1t8', 22, 22],
  ['vnk027nho2i8vdvim3dgy4xiu', 20, 22],
  ['t00pvno9m80j73htlgrv17n8o', 18, 22],
  ['z8ix8q4vcdl034g9w48379a20', 20, 20],
  ['skkabu114e6jx35lubkru7r9w', 18, 20],
  ['j1zm9r4tkw6api4y6jgmpfy9q', 18, 18],
  ['ky1swihaihy6dn8iz9aoffpvp', 20, 15],
  ['idnz7wviiz1fau5ti6212cdun', 17, 15],
  ['aa9oidzcdxfccv5iw2ix3wefn', 40, 12],
  ['t56epfh5lvecmhf40dzonyunb', 38, 12],
  ['ibcuu346cvswtwviofyjnp7dh', 12, 12],
];

type DriftChain = { id: string; chain: AdminContentChain | null };

export async function loader({ request }: Route.LoaderArgs) {
  const chains: DriftChain[] = await Promise.all(
    DRIFT.map(async ([id]) => ({ id, chain: await adminGet<AdminContentChain>(request, `/api/admin/content/${id}`).catch(() => null) })),
  );
  return { chains };
}

export const meta: Route.MetaFunction = () => [{ title: `漂移复核 · ${SITE.name} 后台` }];

function Row({ chain }: { chain: DriftChain }) {
  const { run, pending } = useAdminAction();
  const [score, setScore] = useState("");
  const c = chain.chain;
  const id = chain.id;
  const meta = DRIFT.find(([did]) => did === id)!;
  const p = c?.publication ?? null;
  const version = c?.override?.version ?? 0;
  const restored = Boolean(p?.selected) || (c?.override?.fields as Record<string, unknown> | undefined)?.selected === true;
  const restore = async () => {
    const fields: Record<string, unknown> = { selected: true };
    if (score.trim()) fields.score = Number(score);
    await run("POST", `/api/admin/content/${id}/override`, { fields, reason: `漂移复核：人工恢复精选（批量重评分 ${meta[1]}→${meta[2]}）`, version }, { label: `restore-${id}`, success: "已恢复精选并重新发布" });
    setScore("");
  };
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1 py-3">
      <span className="mono w-[86px] shrink-0 text-[12px] text-ink-4">{meta[1]} → {meta[2]}</span>
      <span className="min-w-0 flex-1">
        <Link viewTransition to={`/admin/content/${id}`} className="block truncate text-[14px] font-medium text-ink hover:text-accent">
          {p?.title ?? c?.article.title ?? id}
        </Link>
        <span className="text-[12px] text-ink-4">
          {c?.article.source_name ?? ""}{p ? ` · 现分 ${p.score ?? "—"} · ${p.selected ? "精选中" : "已撤出"}` : " · 读取失败"}
        </span>
      </span>
      {restored ? (
        <Badge tone="ok">已恢复</Badge>
      ) : (
        <span className="flex shrink-0 items-center gap-2">
          <Input value={score} onChange={(e) => setScore(e.target.value)} placeholder="打分(选填)" inputMode="numeric" className="w-[92px]" />
          <Button tone="primary" size="sm" onClick={restore} busy={pending === `restore-${id}`}>恢复精选</Button>
        </span>
      )}
    </li>
  );
}

export default function ReviewDrift({ loaderData }: Route.ComponentProps) {
  return (
    <AdminPage
      title="漂移复核（临时）"
      subtitle="批量重评分把 49 条门槛边缘稿撤出了精选。逐条看：要捞回的点「恢复精选」（可同时打一个人工分，压过模型分）；不打分的维持撤出。复核结束后删除本页。"
    >
      <ul className="card divide-y divide-line-soft">
        {loaderData.chains.map((chain) => <Row key={chain.id} chain={chain} />)}
      </ul>
    </AdminPage>
  );
}
