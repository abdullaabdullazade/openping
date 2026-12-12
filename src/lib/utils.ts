import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** Join conditional class names; on Tailwind conflicts the later utility wins. */
export const cn = (...classes: ClassValue[]) => twMerge(clsx(classes));
