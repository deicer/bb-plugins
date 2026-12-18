import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  extractAssetNameFromSrc,
  isAllowedImageMime,
  type AllowedImageMime,
} from "../assets.ts";
import {
  type InlineToken,
  type MarkdownBlock,
  type WikiTarget,
  isSafeUrl,
  parseInlineTokens,
  parseMarkdownBlocks,
  resolveWikiTarget,
} from "../markdown.ts";
import { ActionTooltip } from "./Tooltip.tsx";

/** Base64 payload of one stored image, returned by the `asset_read` RPC. */
export interface LoadedAsset {
  dataBase64: string;
  mime: string;
}

/** A payload whose MIME type already passed the allow-list check. */
interface VerifiedAsset {
  dataBase64: string;
  mime: AllowedImageMime;
}

/** At most this many decoded images stay in memory per window. */
const ASSET_CACHE_LIMIT = 64;
/** keyed by `<storageScope>:<fileName>` so two stores never share an image. */
const assetCache = new Map<string, VerifiedAsset>();

function verifyAsset(asset: LoadedAsset | null): VerifiedAsset | null {
  if (asset === null || !isAllowedImageMime(asset.mime)) return null;
  return { dataBase64: asset.dataBase64, mime: asset.mime };
}

function cacheAsset(key: string, asset: VerifiedAsset): void {
  assetCache.delete(key);
  assetCache.set(key, asset);
  while (assetCache.size > ASSET_CACHE_LIMIT) {
    const oldest = assetCache.keys().next().value;
    if (oldest === undefined) break;
    assetCache.delete(oldest);
  }
}

interface AssetImageProps {
  alt: string;
  fileName: string;
  storageScope: string;
  loadAsset?: (fileName: string) => Promise<LoadedAsset | null>;
}

/**
 * Renders one image from the plugin store. Only a validated `.assets/` name is
 * ever requested, so a note cannot make the renderer fetch an arbitrary URL.
 */
function AssetImage({
  alt,
  fileName,
  storageScope,
  loadAsset,
}: AssetImageProps) {
  const key = `${storageScope}:${fileName}`;
  const [asset, setAsset] = useState<VerifiedAsset | null>(
    () => assetCache.get(key) ?? null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (loadAsset === undefined) return;
    const cached = assetCache.get(key);
    if (cached !== undefined) {
      setAsset(cached);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setAsset(null);
    setFailed(false);
    void loadAsset(fileName)
      .then((loaded) => {
        if (cancelled) return;
        // Only the four allow-listed MIME types may become a `data:` URL.
        const verified = verifyAsset(loaded);
        if (verified === null) {
          setFailed(true);
          return;
        }
        cacheAsset(key, verified);
        setAsset(verified);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [fileName, key, loadAsset]);

  if (loadAsset === undefined) {
    return (
      <span className="text-muted-foreground">
        {alt === "" ? fileName : alt}
      </span>
    );
  }

  if (failed) {
    return (
      <span className="my-2 inline-flex items-center gap-1 rounded border border-dashed border-border px-2 py-1 text-[11px] text-muted-foreground">
        <Icon name="Image" className="size-3.5 shrink-0" />
        Не удалось загрузить картинку
      </span>
    );
  }

  if (asset === null) {
    return (
      <span className="my-2 inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-muted-foreground">
        <Icon name="LoaderCircle" className="size-3.5 shrink-0 animate-spin" />
        Загрузка картинки…
      </span>
    );
  }

  return (
    <img
      src={`data:${asset.mime};base64,${asset.dataBase64}`}
      alt={alt}
      className="my-2 max-h-80 max-w-full rounded-md border border-border object-contain"
    />
  );
}

interface InlineOptions {
  wikiTargets: ReadonlyArray<WikiTarget>;
  onOpenWikiLink?: (target: string, resolved: WikiTarget | null) => void;
  loadAsset?: (fileName: string) => Promise<LoadedAsset | null>;
  storageScope: string;
}

function noteTitle(target: string): string {
  return target.trim().replace(/\.md$/iu, "").trim();
}

function renderWikiLink(
  key: number,
  token: Extract<InlineToken, { type: "wikilink" }>,
  options: InlineOptions,
): ReactNode {
  const open = options.onOpenWikiLink;
  const named = noteTitle(token.target);
  // `[[.md]]` names nothing at all: render it as literal text, never as a
  // "create a note" button with empty quotes.
  if (open === undefined || named === "") {
    return (
      <span key={key} className="text-muted-foreground">
        {token.label}
      </span>
    );
  }
  const resolved = resolveWikiTarget(token.target, options.wikiTargets);
  const activate = (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.preventDefault();
    event.stopPropagation();
    open(token.target, resolved);
  };

  if (resolved === null) {
    const title = named;
    return (
      <ActionTooltip
        key={key}
        label={`Не найдено — нажмите, чтобы создать заметку «${title}».md`}
      >
        <button
          type="button"
          onClick={activate}
          aria-label={`Создать заметку «${title}».md и открыть`}
          className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded border border-dashed border-border px-1 align-baseline text-[0.95em] text-muted-foreground hover:border-primary/60 hover:text-foreground"
        >
          <Icon name="FileText" className="size-3 shrink-0" />
          {token.label}
        </button>
      </ActionTooltip>
    );
  }

  return (
    <ActionTooltip
      key={key}
      label={
        resolved.kind === "note"
          ? `Открыть заметку «${resolved.title}»`
          : `Открыть диаграмму «${resolved.title}»`
      }
    >
      <button
        type="button"
        onClick={activate}
        aria-label={`Открыть «${resolved.title}»`}
        className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded border border-primary/30 bg-primary/5 px-1 align-baseline text-[0.95em] text-primary hover:bg-primary/10"
      >
        <Icon
          name={resolved.kind === "note" ? "FileText" : "Network"}
          className="size-3 shrink-0"
        />
        {token.label}
      </button>
    </ActionTooltip>
  );
}

function renderInline(
  tokens: readonly InlineToken[],
  options: InlineOptions,
): ReactNode {
  return tokens.map((token, index) => {
    switch (token.type) {
      case "text":
        return <Fragment key={index}>{token.text}</Fragment>;
      case "bold":
        return (
          <strong key={index}>{renderInline(token.children, options)}</strong>
        );
      case "italic":
        return <em key={index}>{renderInline(token.children, options)}</em>;
      case "strike":
        return <s key={index}>{renderInline(token.children, options)}</s>;
      case "code":
        return (
          <code
            key={index}
            className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]"
          >
            {token.text}
          </code>
        );
      case "image": {
        const fileName = extractAssetNameFromSrc(token.src);
        if (fileName !== null) {
          return (
            <AssetImage
              // Duplicate images in one paragraph need distinct React keys;
              // the storage scope keeps two stores from sharing a cached file.
              key={`${index}:${options.storageScope}:${fileName}`}
              alt={token.alt}
              fileName={fileName}
              storageScope={options.storageScope}
              loadAsset={options.loadAsset}
            />
          );
        }
        // Remote images are never loaded silently; a safe URL becomes a link.
        if (isSafeUrl(token.src)) {
          return (
            <a
              key={index}
              href={token.src}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline underline-offset-2"
            >
              {token.alt.trim() === "" ? token.src : token.alt}
            </a>
          );
        }
        return (
          <span key={index} className="text-muted-foreground">
            {token.alt.trim() === "" ? "Картинка" : token.alt}
          </span>
        );
      }
      case "wikilink":
        return renderWikiLink(index, token, options);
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
  /** Notes and diagrams a `[[wiki-link]]` may resolve to. */
  wikiTargets?: ReadonlyArray<WikiTarget>;
  /** Enables clickable wiki-links; unresolved targets create a new note. */
  onOpenWikiLink?: (target: string, resolved: WikiTarget | null) => void;
  /** Loads `![alt](.assets/…)` images; without it they render as their name. */
  loadAsset?: (fileName: string) => Promise<LoadedAsset | null>;
  /** Store identity for the image cache (`kv` or the resolved disk folder). */
  storageScope?: string;
}

/**
 * Safe Markdown renderer: every node is created by React from parsed data, so
 * note content can never inject markup or script.
 */
export function MarkdownView({
  source,
  onToggleCheckbox,
  blocks,
  wikiTargets = [],
  onOpenWikiLink,
  loadAsset,
  storageScope = "kv",
}: MarkdownViewProps) {
  const parsed = blocks ?? parseMarkdownBlocks(source);
  const options: InlineOptions = {
    wikiTargets,
    onOpenWikiLink,
    loadAsset,
    storageScope,
  };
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
                {renderInline(block.tokens, options)}
              </div>
            );
          }
          case "paragraph":
            return (
              <p key={index} className="whitespace-pre-wrap break-words">
                {renderInline(block.tokens, options)}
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
                {renderInline(block.tokens, options)}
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
                    {renderInline(item.tokens, options)}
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
