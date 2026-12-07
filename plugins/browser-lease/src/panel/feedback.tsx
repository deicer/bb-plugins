/** One-line notice for a surface that has nothing to show yet. */
import type { ReactNode } from "react";
import { EmptyStatePanel } from "@/components/ui/empty-state";

export function Notice({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "warning" | "danger";
}) {
  const toneClass =
    tone === "danger"
      ? "border-destructive/40 bg-destructive/10 text-destructive"
      : tone === "warning"
        ? "border-border bg-muted text-foreground"
        : "border-border bg-muted text-muted-foreground";
  return (
    <p
      className={`rounded-md border px-3 py-2 text-xs leading-5 ${toneClass}`}
    >
      {children}
    </p>
  );
}

export function EmptyState({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <EmptyStatePanel>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{description}</p>
    </EmptyStatePanel>
  );
}
