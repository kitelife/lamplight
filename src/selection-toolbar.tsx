import { useEffect, useRef, useState } from "react";
import { Button } from "@/registry/components/button/button";
import { Textarea } from "@/registry/components/textarea/textarea";
import type { SelectionAt } from "@/selection";
import styles from "./app.module.css";

interface Props {
  sel: SelectionAt;
  /** Pane width, to keep the toolbar inside it. */
  paneWidth: number;
  onTranslate: () => void;
  onAsk: (prompt: string) => void;
  /** Save a remark on the selection; the model is not involved. */
  onNote: (note: string) => void;
  onClose: () => void;
}

/** The floating bar over a text selection: translate, ask with a prompt, or
 *  write a note for yourself. */
export function SelectionToolbar({ sel, paneWidth, onTranslate, onAsk, onNote, onClose }: Props) {
  const [mode, setMode] = useState<"ask" | "note" | null>(null);
  const [text, setText] = useState("");
  const toolbarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!mode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, onClose]);

  const width = mode ? 380 : 370;
  const left = Math.max(8, Math.min(sel.x - width / 2, paneWidth - width - 8));
  const top = sel.y + 8;

  const submit = () => {
    const v = text.trim();
    if (!v) return;
    if (mode === "note") onNote(v);
    else onAsk(v);
  };

  const openMode = (next: "ask" | "note") => {
    setText("");
    setMode(next);
  };

  return (
    <div
      ref={toolbarRef}
      className={styles.selToolbar}
      data-lp-toolbar=""
      role="toolbar"
      aria-label="划选操作"
      style={{ left, top: Math.max(8, top), width }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        // Keep the press from dragging the selection the bar is about; the
        // click still fires. The textarea needs its default, though.
        if (!mode) e.preventDefault();
      }}
    >
      {!mode ? (
        <>
          <span className={styles.selPreview}>{sel.text.length > 60 ? sel.text.slice(0, 60) + "…" : sel.text}</span>
          <Button size="sm" variant="secondary" onClick={onTranslate}>
            翻译
          </Button>
          <Button size="sm" variant="secondary" onClick={() => openMode("ask")}>
            Ask…
          </Button>
          <Button size="sm" variant="secondary" onClick={() => openMode("note")}>
            标记
          </Button>
        </>
      ) : (
        <div className={styles.selAsk}>
          <Textarea
            label={mode === "note" ? "备注" : "指令"}
            rows={3}
            autoFocus
            value={text}
            placeholder={
              mode === "note"
                ? "写下针对选中内容的备注，仅保存在本地，不会调用模型"
                : "针对选中内容输入指令，如：解释这句话 / 这里的术语是什么意思"
            }
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Only a plain Enter submits: not Shift+Enter (a newline), and
              // not the Enter that confirms an IME composition (229).
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className={styles.selAskRow}>
            <span className={styles.selQuote}>{sel.text.length > 80 ? sel.text.slice(0, 80) + "…" : sel.text}</span>
            <div className={styles.selAskButtons}>
              <Button size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button size="sm" onClick={submit} disabled={!text.trim()}>
                {mode === "note" ? "保存" : "提交"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
