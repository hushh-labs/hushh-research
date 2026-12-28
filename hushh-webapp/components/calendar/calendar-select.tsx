"use client";

import {
  Children,
  isValidElement,
  useMemo,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@hushh/morphy/ui/searchable-combobox";
import { cn } from "@/lib/utils";
import styles from "./calendar-presentation.module.css";

function flattenOptionLabel(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenOptionLabel).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return flattenOptionLabel(node.props.children);
  }
  return "";
}

function extractSelectOptions(children: ReactNode): MorphyComboboxOption[] {
  const result: MorphyComboboxOption[] = [];
  const visit = (nodes: ReactNode) => {
    for (const child of Children.toArray(nodes)) {
      if (!isValidElement<{ value?: string | number | readonly string[]; disabled?: boolean; label?: string; children?: ReactNode }>(child)) {
        continue;
      }
      if (child.type === "option") {
        const label = child.props.label ?? flattenOptionLabel(child.props.children);
        const rawValue = child.props.value;
        const value =
          rawValue !== undefined
            ? Array.isArray(rawValue)
              ? String(rawValue[0] ?? "")
              : String(rawValue)
            : label;
        result.push({
          value,
          label,
          disabled: Boolean(child.props.disabled),
        });
      } else if (child.props.children) {
        visit(child.props.children);
      }
    }
  };
  visit(children);
  return result;
}

export function CalendarSelect({
  className,
  children,
  value,
  defaultValue,
  onChange,
  disabled,
  id,
  name,
  required,
  popoverSide,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
}: ComponentProps<"select"> & { popoverSide?: "top" | "bottom" }) {
  const extractedOptions = useMemo(() => extractSelectOptions(children), [children]);
  const placeholderOption = useMemo(
    () => extractedOptions.find((opt) => opt.value === "") ?? null,
    [extractedOptions],
  );
  const selectableOptions = useMemo(
    () =>
      placeholderOption
        ? extractedOptions.filter((opt) => opt.value !== "")
        : extractedOptions,
    [extractedOptions, placeholderOption],
  );

  const isControlled = value !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() =>
    defaultValue !== undefined
      ? String(defaultValue)
      : (extractedOptions[0]?.value ?? ""),
  );
  const currentValue = isControlled ? String(value ?? "") : uncontrolledValue;

  const handleValueChange = (nextValue: string) => {
    if (!isControlled) {
      setUncontrolledValue(nextValue);
    }
    if (onChange) {
      const syntheticEvent = {
        target: { value: nextValue, name: name ?? "" },
        currentTarget: { value: nextValue, name: name ?? "" },
      } as unknown as ChangeEvent<HTMLSelectElement>;
      onChange(syntheticEvent);
    }
  };

  return (
    <span className={styles.selectField}>
      <MorphyCombobox
        id={id}
        name={name}
        side={popoverSide}
        collisionPadding={12}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        aria-required={ariaRequired ?? (required || undefined)}
        placeholder={placeholderOption?.label ?? "Select..."}
        value={currentValue}
        onValueChange={handleValueChange}
        options={selectableOptions}
        className={cn(
          "ui-text-input-value h-11 min-h-11 w-full border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)] font-normal [font-family:var(--font-app-body)] text-[length:var(--type-input-value-size,14px)] leading-[var(--type-input-value-line,22px)] sm:text-[length:var(--type-input-value-size,14px)]",
          className,
        )}
      />
    </span>
  );
}
