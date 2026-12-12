import { TriangleAlert } from "lucide-react";
import { forwardRef } from "react";
import { cn } from "@/lib/utils";

// Shared bits for the sign-in / sign-up forms (Slack look)
export const AuthHeading = ({ title, subtitle }: { title: string; subtitle: string }) => (
  <div className="text-center mb-8">
    <h1 className="text-[42px] leading-[46px] font-bold tracking-tight text-[#1d1c1d]">{title}</h1>
    <p className="mt-3 text-lg text-[#454245]">{subtitle}</p>
  </div>
);

export const AuthError = ({ message }: { message: string }) =>
  message ? (
    <div className="mb-4 flex items-center gap-x-2 rounded-md border border-[#e01e5a]/30 bg-[#e01e5a]/10 p-3 text-sm text-[#a01042]">
      <TriangleAlert className="size-4 shrink-0" />
      <p>{message}</p>
    </div>
  ) : null;

export const AuthInput = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        "h-11 w-full rounded-lg border border-[#868686] px-3 text-lg text-[#1d1c1d] outline-none placeholder:text-[#868686]",
        "focus:border-[#1264a3] focus:shadow-[0_0_0_4px_rgba(29,155,209,0.3)] disabled:opacity-60",
        className
      )}
      {...props}
    />
  )
);
AuthInput.displayName = "AuthInput";

export const AuthButton = ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button
    className="h-11 w-full rounded-lg bg-[#611f69] text-lg font-bold text-white shadow-sm hover:bg-[#4a154b] disabled:opacity-60"
    {...props}
  >
    {children}
  </button>
);

export const AuthSwitch = ({ text, action, onClick }: { text: string; action: string; onClick: () => void }) => (
  <p className="mt-6 text-center text-[15px] text-[#616061]">
    {text}{" "}
    <button type="button" className="font-bold text-[#1264a3] hover:underline" onClick={onClick}>
      {action}
    </button>
  </p>
);
