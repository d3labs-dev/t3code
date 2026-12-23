import type { FilterGroup } from "../../ui/NavigationBar.tsx";

/** The groups that hide threads: those set to anything but their first item, "all". */
export function filteringGroups(groups: ReadonlyArray<FilterGroup>): ReadonlyArray<FilterGroup> {
  return groups.filter((group) => group.items.some((item, index) => index > 0 && item.on));
}
