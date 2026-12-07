"use client";

import { useRouter } from "next/navigation";
import { markReminded } from "@/lib/actions";

// Opening WhatsApp with the reminder is the reminder. The time is
// recorded as he taps, the same way sharing a bill marks it sent — there
// is no second button to remember.

export default function RemindButton({
  clientId,
  href,
  label,
}: {
  clientId: string;
  href: string;
  label: string;
}) {
  const router = useRouter();
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="btn-primary w-full text-lg"
      onClick={() => {
        void markReminded(clientId).then(() => router.refresh());
      }}
    >
      {label}
    </a>
  );
}
