import type { WorkHome } from "./workTypes";

/** The slugs of Home's project cards, most important first (see homeOrder.mjs). */
export function orderProjects(projects: ReadonlyArray<WorkHome["projects"][number]>): string[];
