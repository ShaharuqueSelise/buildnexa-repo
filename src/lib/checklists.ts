// Punch item checklists (Block A, Part 2). The limits here are the ones the punch and projects
// Functions enforce (functions/punch/index.js CHECKLIST_*, functions/projects/index.js TEMPLATE_*);
// the screens use them to stop before the server has to.
export type ChecklistEntry = { id: string; text: string; done: boolean; doneByUserId?: string; doneByName?: string; doneAt?: string;
  /** Daily logs only: answered "Not today" (the line doesn't apply that day). */
  skipped?: boolean };
/** everyDay: daily log templates only; the lines go on each new day's log by themselves. */
export type ChecklistTemplate = { id: string; name: string; items: string[]; everyDay?: boolean };

/** Lines per checklist, characters per line. */
export const CHECKLIST_MAX_LINES = 30;
export const CHECKLIST_LINE_MAX = 120;
/** Templates per project, characters in a template name. */
export const TEMPLATES_MAX = 20;
export const TEMPLATE_NAME_MAX = 60;

/**
 * Inspection templates (Inspections, Part 2): up to 80 lines of 160 characters; a line starting
 * with "#" is a section heading, and the same line may stand under two headings. The same limits as
 * functions/projects/index.js INSPECTION_* and functions/inspections/index.js.
 */
export const INSPECTION_MAX_LINES = 80;
export const INSPECTION_LINE_MAX = 160;
export const isHeading = (line: string) => line.trimStart().startsWith("#");
/** A textarea's inspection lines: headings normalised to "# Name", bullets dropped, no de-duplication. */
export const inspectionLinesOf = (text: string): string[] => {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim().slice(0, INSPECTION_LINE_MAX);
    if (!line) continue;
    out.push(isHeading(line) ? `# ${line.replace(/^#+\s*/, "")}` : line);
  }
  return out;
};

/** The lines not ticked yet. */
export const openLines = (list: readonly ChecklistEntry[] | null | undefined): ChecklistEntry[] => (list ?? []).filter((e) => !e.done);

/** "3 of 5" style counts for a chip. */
export const checklistCounts = (list: readonly ChecklistEntry[] | null | undefined) => {
  const all = list ?? [];
  return { done: all.filter((e) => e.done).length, total: all.length };
};

/** Splits a textarea into clean, unique lines (what the template editor and the add-lines box send). */
export const linesOf = (text: string): string[] => {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim().slice(0, CHECKLIST_LINE_MAX);
    if (line && !out.some((x) => x.toLowerCase() === line.toLowerCase())) out.push(line);
  }
  return out.slice(0, CHECKLIST_MAX_LINES);
};
