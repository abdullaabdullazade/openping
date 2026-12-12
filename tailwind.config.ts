import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

// shadcn/ui colour tokens: each maps to an HSL variable in globals.css
// (light values in :root, dark values under .dark).
const token = (name: string) => `hsl(var(--${name}))`;
const pair = (name: string) => ({ DEFAULT: token(name), foreground: token(`${name}-foreground`) });

export default {
  darkMode: ["class"],
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      // Slack's typeface, with the usual fallbacks
      fontFamily: { sans: ["Lato", "Helvetica Neue", "Arial", "sans-serif"] },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      colors: {
        background: token("background"),
        foreground: token("foreground"),
        border: token("border"),
        input: token("input"),
        ring: token("ring"),
        card: pair("card"),
        popover: pair("popover"),
        primary: pair("primary"),
        secondary: pair("secondary"),
        muted: pair("muted"),
        accent: pair("accent"),
        destructive: pair("destructive"),
      },
    },
  },
  plugins: [animate],
} satisfies Config;
