"use client";

// Slack-style sign-in page: white page, logo on top, centred narrow form.

import Image from "next/image";
import { useState } from "react";

import type { SignInFlow } from "../types";
import { SignInCard } from "./sign-in-card";
import { SignUpCard } from "./sign-up-card";

// Invitation links carry ?signup=1 and open on "Create your account".
const initialFlow = (): SignInFlow =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("signup") ? "signUp" : "signIn";

export const AuthScreen = () => {
  const [flow, setFlow] = useState<SignInFlow>(initialFlow);
  const Card = flow === "signIn" ? SignInCard : SignUpCard;

  return (
    <div className="flex min-h-screen w-full flex-col items-center bg-white px-4">
      <div className="flex items-center gap-2 pb-10 pt-12">
        <Image src="/logo.svg" width={36} height={36} alt="" priority />
        <span className="text-[28px] font-black tracking-tight text-[#1d1c1d]">openping</span>
      </div>
      <div className="w-full max-w-[400px]">
        <Card setState={setFlow} />
      </div>
      <p className="mt-auto py-8 text-[13px] text-[#616061]">Self-hosted · your data stays on your servers</p>
    </div>
  );
};
