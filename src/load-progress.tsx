import { useEffect, useState } from "react";
import type { LoadStage } from "@/types";
import styles from "./app.module.css";

/** Each stage's floor and ceiling on the bar, in percent. While a stage
 *  lasts the bar creeps toward its ceiling, so a slow hidden-window render
 *  or a large page never looks frozen; it crosses to the next range only
 *  when the stage itself advances. */
const STAGES: Record<Exclude<LoadStage, "done">, { floor: number; ceiling: number; label: string }> = {
  fetch: { floor: 8, ceiling: 38, label: "正在抓取文档" },
  prepare: { floor: 40, ceiling: 70, label: "正在渲染网页脚本" },
  clean: { floor: 74, ceiling: 86, label: "正在清洗内容" },
  render: { floor: 88, ceiling: 97, label: "正在呈现文档" },
};

const STEP_MS = 120;
const DONE_HOLD_MS = 260;
const FADE_MS = 200;

/** LoadProgress paints the thin loading bar at the top of the reading pane.
 *  It stays mounted in the pane and renders nothing while no document is
 *  loading; finishing fills the bar, holds it briefly, then fades it out. */
export function LoadProgress({ stage }: { stage?: LoadStage }) {
  const [value, setValue] = useState(0);
  const [phase, setPhase] = useState<"hidden" | "shown" | "leaving">("hidden");

  useEffect(() => {
    if (stage === undefined) {
      setPhase("hidden");
      setValue(0);
      return;
    }
    if (stage === "done") {
      setPhase("shown");
      setValue(100);
      const leave = window.setTimeout(() => setPhase("leaving"), DONE_HOLD_MS);
      const hide = window.setTimeout(() => {
        setPhase("hidden");
        setValue(0);
      }, DONE_HOLD_MS + FADE_MS);
      return () => {
        window.clearTimeout(leave);
        window.clearTimeout(hide);
      };
    }
    const { floor, ceiling } = STAGES[stage];
    setPhase("shown");
    // "fetch" always begins a load, so the bar restarts at its floor; later
    // stages keep whatever the bar already reached.
    setValue((v) => (stage === "fetch" ? floor : Math.max(v, floor)));
    const timer = window.setInterval(() => {
      setValue((v) => {
        if (v >= ceiling) return v;
        // Ease toward the ceiling: quick at first, then settling, so a long
        // wait still shows motion without ever reaching the next stage.
        return Math.min(ceiling, v + Math.max(0.35, (ceiling - v) * 0.12));
      });
    }, STEP_MS);
    return () => window.clearInterval(timer);
  }, [stage]);

  if (phase === "hidden") return null;
  const label = stage === undefined || stage === "done" ? "加载完成" : STAGES[stage].label;
  return (
    <div
      className={styles.loadProgress + (phase === "leaving" ? " " + styles.loadProgressLeaving : "")}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
    >
      <div className={styles.loadProgressBar} style={{ width: `${value}%` }} />
    </div>
  );
}
