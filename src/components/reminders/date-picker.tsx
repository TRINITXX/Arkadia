import { useEffect, useState, type FormEvent } from "react";
import { KIT } from "@/components/reminders/reminder-kit";
import { pickedAt, toDatetimeLocal } from "@/lib/reminderMenu";

/**
 * « Choisir une date »: a local date and time, strictly after now; « OK » gives
 * it as ISO UTC (`onPick`). A value `pickedAt` refuses (the time has passed,
 * or it falls in the clocks' gap) says so instead of doing nothing.
 */
export function DatePicker({
  initial,
  onPick,
}: {
  /** What the field starts on. */
  initial: Date;
  onPick: (at: string) => void;
}) {
  const [value, setValue] = useState(() => toDatetimeLocal(initial));
  const [refused, setRefused] = useState(false);
  // What « not before now » is measured against: moves on while it is open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // Said as soon as the value is refused, never behind a greyed « OK »: a
  // disabled button would also swallow the click and the Enter key.
  const invalid = value !== "" && pickedAt(value, now) === null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const at = pickedAt(value, Date.now());
    if (at) onPick(at);
    else setRefused(true);
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      className="mt-2 flex flex-wrap items-center gap-1.5"
    >
      <input
        type="datetime-local"
        value={value}
        min={toDatetimeLocal(new Date(now))}
        onChange={(e) => {
          setValue(e.target.value);
          setNow(Date.now());
          setRefused(false);
        }}
        aria-label="Date et heure du rappel"
        className="min-w-0 rounded-lg bg-zinc-900 px-2 py-1 text-[12px] text-zinc-200 outline-none ring-1 ring-inset ring-white/10 [color-scheme:dark] focus:ring-white/25"
      />
      <button type="submit" disabled={value === ""} className={KIT.chipOn}>
        OK
      </button>
      {(refused || invalid) && (
        <span role="alert" className="text-[11px] text-amber-300">
          Choisissez une date à venir
        </span>
      )}
    </form>
  );
}
