import { expect, it } from "@effect/vitest";

import type { FilterGroup } from "../../ui/NavigationBar.tsx";
import { filteringGroups } from "./threadListFilterChips.ts";

const group = (title: string, labels: ReadonlyArray<string>, selected: string): FilterGroup => ({
  items: labels.map((label) => ({ id: label, title: label, group: title, on: label === selected })),
  select: () => true,
});
const environments = (selected: string) =>
  group("Environment", ["All environments", "Laptop", "Server"], selected);
const projects = (selected: string) => group("Project", ["All projects", "Website"], selected);

it("names each filter that hides threads, and nothing while the list shows them all", () => {
  const shown = (environment: string, project: string) =>
    filteringGroups([environments(environment), projects(project)]).map(
      ({ items }) => items.find((item) => item.on)?.title,
    );
  expect(shown("All environments", "All projects")).toEqual([]);
  expect(shown("All environments", "Website")).toEqual(["Website"]);
  expect(shown("Server", "All projects")).toEqual(["Server"]);
  expect(shown("Server", "Website")).toEqual(["Server", "Website"]);
});
