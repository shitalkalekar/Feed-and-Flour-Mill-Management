"use client";

import { PrintButton } from "@/components/common";
import type { Lang } from "@/lib/i18n/i18n";

const LINKS = [
  { section: "receipts", mr: "पावती नोंदी", en: "Receipts" },
  { section: "grain", mr: "धान्य अहवाल", en: "Grain" },
  { section: "customers", mr: "ग्राहक उधारी", en: "Customers" },
  { section: "summary", mr: "सारांश", en: "Summary" },
] as const;

/** CSV download links (one per report section) + print-to-PDF for the page. */
export function ReportActions({ query, lang }: { query: string; lang: Lang }) {
  return (
    <div className="no-print flex flex-wrap items-center gap-3">
      {LINKS.map((l) => (
        <a
          key={l.section}
          href={`/api/owner/reports/export?${query}&section=${l.section}`}
          download
          className="inline-flex h-10 w-auto items-center gap-2 whitespace-nowrap rounded-xl border border-rose-200 bg-white px-[18px] py-2 text-sm font-medium text-rose-900 transition-all hover:border-rose-300 hover:bg-rose-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 focus-visible:ring-offset-2 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
        >
          <span>⬇</span>
          <span>{lang === "mr" ? l.mr : l.en} CSV</span>
        </a>
      ))}
      <PrintButton
        label={lang === "mr" ? "🖨 प्रिंट / PDF" : "🖨 Print / PDF"}
        className="inline-flex h-10 w-auto items-center gap-2 whitespace-nowrap rounded-xl border border-rose-200 bg-white px-4.5 py-2 text-sm font-medium text-rose-900 transition-all hover:border-rose-300 hover:bg-rose-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 focus-visible:ring-offset-2 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
      />
    </div>
  );
}
