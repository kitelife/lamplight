import { useEffect, useRef, useState } from "react";
import { Button } from "@/registry/components/button/button";
import { Textarea } from "@/registry/components/textarea/textarea";
import styles from "./app.module.css";

interface Props {
  /** Where the context menu opened, in viewport coordinates. */
  x: number;
  y: number;
  onTranslate: () => void;
  onAsk: (question: string) => void;
  onClose: () => void;
}

/** The document's context menu: translate its main body, or ask about it. */
export function DocMenu({ x, y, onTranslate, onAsk, onClose }: Props) {
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const width = asking ? 340 : 190;
  const height = asking ? 200 : 88;
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8));

  const submit = () => {
    const q = question.trim();
    if (q) onAsk(q);
  };

  return (
    <div
      ref={rootRef}
      className={styles.docMenu + (asking ? " " + styles.docMenuAsk : "")}
      style={{ left, top, width }}
      role="menu"
      aria-label="正文操作"
      onContextMenu={(e) => e.preventDefault()}
    >
      {asking ? (
        <>
          <Textarea
            label="问题"
            rows={3}
            autoFocus
            value={question}
            placeholder="基于正文提问，如：这篇文章的核心结论是什么？"
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className={styles.docMenuRow}>
            <Button size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button size="sm" onClick={submit} disabled={!question.trim()}>
              提交
            </Button>
          </div>
        </>
      ) : (
        <>
          <button type="button" role="menuitem" className={styles.docMenuItem} onClick={onTranslate}>
            正文翻译
          </button>
          <button type="button" role="menuitem" className={styles.docMenuItem} onClick={() => setAsking(true)}>
            正文问答…
          </button>
        </>
      )}
    </div>
  );
}
