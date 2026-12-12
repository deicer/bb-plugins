import { Fragment, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  type InlineToken,
  type MarkdownBlock,
  parseInlineTokens,
  parseMarkdownBlocks,
} from "../markdown.ts";

function renderInline(tokens: readonly InlineToken[]): ReactNode {
  return tokens.map((token, index) => {
    switch (token.type) {
      case "text":
        return <Fragment key={index}>{token.text}</Fragment>;
      case "bold":
        return <strong key={index}>{renderInline(token.children)}</strong>;
      case "italic":
        return <em key={index}>{renderInline(token.children)}</em>;
      case "strike":
        return <s key={index}>{renderInline(token.children)}</s>;
      case "code":
        return (
          <code
            key={index}
            className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]"
          >
            {token.text}
          </code>
        );
      case "link":
        return (
          <a
            key={index}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-2"
          >
            {token.text}
          </a>
        );
      default:
        return null;
    }
  });
}

export interface MarkdownViewProps {
  source: string;
  /** Enables interactive checkboxes; omitted renders them read-only. */
  onToggleCheckbox?: (lineIndex: number) => void;
  blocks?: MarkdownBlock[];
}

/**
 * Safe Markdown renderer: every node is created by React from parsed data, so
 * note content can never inject markup or script.
 */
export function MarkdownView({
  source,
  onToggleCheckbox,
  blocks,
}: MarkdownViewProps) {
  const parsed = blocks ?? parseMarkdownBlocks(source);
  if (parsed.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Заметок пока нет — переключитесь в «Правку» и добавьте текст.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2 text-sm leading-relaxed">
      {parsed.map((block, index) => {
        switch (block.type) {
          case "heading": {
            const level = block.level;
            return (
              <div
                key={index}
                className={cn(
                  "font-semibold text-foreground",
                  level === 1 && "text-lg",
                  level === 2 && "text-base",
                  level === 3 && "text-sm",
                  level === 4 && "text-xs uppercase tracking-wide text-muted-foreground",
                )}
              >
                {renderInline(block.tokens)}
              </div>
            );
          }
          case "paragraph":
            return (
              <p key={index} className="whitespace-pre-wrap break-words">
                {renderInline(block.tokens)}
              </p>
            );
          case "code":
            return (
              <div key={index} className="overflow-hidden rounded-lg border border-border">
                {block.language === "" ? null : (
                  <div className="border-b border-border bg-muted/50 px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                    {block.language}
                  </div>
                )}
                <pre className="overflow-auto bg-muted/30 p-2 font-mono text-[11px] leading-relaxed">
                  <code>{block.text}</code>
                </pre>
              </div>
            );
          case "quote":
            return (
              <blockquote
                key={index}
                className="border-l-2 border-border pl-3 text-muted-foreground"
              >
                {renderInline(block.tokens)}
              </blockquote>
            );
          case "hr":
            return <hr key={index} className="border-border" />;
          case "list": {
            const items = block.items.map((item) => (
              <li key={item.lineIndex} className="break-words">
                <span className="flex items-start gap-1.5">
                  {item.checked === null ? null : (
                    <input
                      type="checkbox"
                      checked={item.checked}
                      readOnly={onToggleCheckbox === undefined}
                      onChange={() => onToggleCheckbox?.(item.lineIndex)}
                      aria-label={
                        item.checked
                          ? "Снять отметку с пункта"
                          : "Отметить пункт выполненным"
                      }
                      className="mt-0.5 size-3.5 cursor-pointer accent-primary"
                    />
                  )}
                  <span
                    className={cn(
                      item.checked === true &&
                        "text-muted-foreground line-through",
                    )}
                  >
                    {renderInline(item.tokens)}
                  </span>
                </span>
              </li>
            ));
            return block.ordered ? (
              <ol key={index} className="list-decimal space-y-1 pl-5">
                {items}
              </ol>
            ) : (
              <ul key={index} className="list-disc space-y-1 pl-4">
                {items}
              </ul>
            );
          }
          default:
            return null;
        }
      })}
    </div>
  );
}

/** Exported for tests/documentation: parse without rendering. */
export { parseInlineTokens };
