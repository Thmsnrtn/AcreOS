import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const split = (text: string): string[] => text.split(",").map((s) => s.trim()).filter(Boolean);

type CommaListInputProps = Omit<React.ComponentProps<typeof Input>, "id" | "value" | "defaultValue" | "onChange"> & {
  id: string;
  label: string;
  labelClassName?: string;
  items: readonly string[];
  onItems: (items: string[]) => void;
};

/**
 * A labelled text box holding a comma-separated list. The box keeps exactly what was
 * typed and reports the list it reads as. Building the text back from the list
 * on every key took out the comma and the space as they were typed: "TX, FL"
 * became "TXFL" and "San Saba" became "SanSaba".
 *
 * It takes `items` once. Give it a `key` that changes with the record.
 */
export function CommaListInput({ id, label, labelClassName, items, onItems, ...input }: CommaListInputProps) {
  const [text, setText] = useState(() => items.join(", "));
  return (
    <>
      <Label htmlFor={id} className={labelClassName}>{label}</Label>
      <Input
        {...input}
        id={id}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onItems(split(e.target.value));
        }}
      />
    </>
  );
}
