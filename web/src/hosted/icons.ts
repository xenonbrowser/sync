// Every Lucide icon. Over 2,000 of them, so only the open picker loads this.
import { icons } from "lucide-react";

/** "AlarmClockCheck" as "Alarm clock check". Lucide names its icons in English only. */
const words = (name: string) =>
  name
    .replace(/(?<=[a-z])(?=[A-Z\d])|(?<=[A-Z])(?=[A-Z][a-z])/g, " ")
    .toLowerCase()
    .replace(/^./, (first) => first.toUpperCase());

export const ALL_ICONS = Object.entries(icons).map(([name, Icon]) => ({ label: words(name), Icon }));
