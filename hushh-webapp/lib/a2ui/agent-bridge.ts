import {
  readA2uiString,
  type A2uiComponent,
  type A2uiSurface,
  type A2uiSurfaces,
} from "./surface-store";
import type { A2uiCapabilityAccent } from "./theme";

export type A2uiFieldValue =
  | string
  | number
  | boolean
  | string[]
  | { start?: string; end?: string };

export type A2uiSurfaceFieldValues = Record<string, A2uiFieldValue>;

export interface A2uiBridgeFieldSnapshot {
  ref: string;
  surfaceId: string;
  component: A2uiComponent["component"];
  fieldName: string;
  label: string;
  value: A2uiFieldValue | "[redacted-secret-ref]";
  secret: boolean;
  hasValue?: boolean;
  actions: readonly string[];
}

export interface A2uiBridgeActionSnapshot {
  ref: string;
  surfaceId: string;
  label: string;
  intent: string;
  requiresConfirmation: boolean;
  disabled: boolean;
}

export interface A2uiBridgeSurfaceSnapshot {
  surfaceId: string;
  title: string | null;
  capabilityAccent: A2uiCapabilityAccent;
  fields: A2uiBridgeFieldSnapshot[];
  actions: A2uiBridgeActionSnapshot[];
}

export interface A2uiBridgeSnapshot {
  schemaVersion: "morphy_a2ui_bridge.v1";
  redacted: true;
  surfaces: A2uiBridgeSurfaceSnapshot[];
}

export interface A2uiBridgeStep {
  /** Matches either `surfaceId:fieldName`, `fieldName`, `label`, or `intent`. */
  ref: string;
  action: "setValue" | "toggle" | "select" | "triggerAction";
  args?: unknown[];
}

export interface A2uiBridgeStepResult {
  ref: string;
  action: A2uiBridgeStep["action"];
  status: "applied" | "denied" | "blocked_secret" | "unknown_ref" | "invalid_args";
  reason?: string;
}

export interface A2uiBridgeActResult {
  results: A2uiBridgeStepResult[];
  appliedCount: number;
  snapshot: A2uiBridgeSnapshot;
}

export interface A2uiBridgeOptions {
  getSurfaces: () => A2uiSurfaces;
  getFieldValues: (surfaceId: string) => A2uiSurfaceFieldValues;
  setFieldValue: (surfaceId: string, fieldName: string, value: A2uiFieldValue) => void;
  /** Client-only presence check for secretRef handles; never reads raw plaintext. */
  hasSecretRefValue?: (secretRef: string) => boolean;
  onSurfaceAction?: (
    surfaceId: string,
    intent: string,
    payload: { fieldValues: A2uiSurfaceFieldValues; secretRefsPresent: string[] },
  ) => void | Promise<void>;
  /** Explicit owner policy hook; defaults to allowing non-secret field edits and requiring explicit allow for actions. */
  allow?: (step: A2uiBridgeStep, target: A2uiBridgeFieldSnapshot | A2uiBridgeActionSnapshot) => boolean | Promise<boolean>;
}

const SECRET_COMPONENTS = new Set<A2uiComponent["component"]>(["PasswordField", "OtpField"]);

export function defaultFieldValuesForSurface(surface: A2uiSurface): A2uiSurfaceFieldValues {
  const defaults: A2uiSurfaceFieldValues = {};
  for (const node of surface.components.values()) {
    switch (node.component) {
      case "TextField":
        defaults[node.fieldName] = node.defaultValue ?? "";
        break;
      case "SelectField":
      case "ComboboxField":
      case "SegmentedFilter":
      case "RadioChoice":
        defaults[node.fieldName] = node.defaultValue ?? node.options[0]?.value ?? "";
        break;
      case "DateRangeField":
        defaults[node.fieldName] = {
          ...(node.defaultStart ? { start: node.defaultStart } : {}),
          ...(node.defaultEnd ? { end: node.defaultEnd } : {}),
        };
        break;
      case "CurrencyField":
        defaults[node.fieldName] = node.defaultAmount ?? 0;
        break;
      case "SliderField":
        defaults[node.fieldName] = node.defaultValue ?? node.min;
        break;
      case "SwitchRow":
        defaults[node.fieldName] = node.defaultChecked ?? false;
        break;
      case "CheckboxGroup":
        defaults[node.fieldName] = node.defaultValues ? [...node.defaultValues] : [];
        break;
      case "TabsView":
        if (node.fieldName) {
          defaults[node.fieldName] = node.defaultValue ?? node.tabs[0]?.value ?? "";
        }
        break;
      default:
        break;
    }
  }
  return defaults;
}

function fieldActionsFor(component: A2uiComponent["component"]): readonly string[] {
  if (SECRET_COMPONENTS.has(component)) return [];
  switch (component) {
    case "SwitchRow":
      return ["toggle", "setValue"];
    case "SelectField":
    case "ComboboxField":
    case "SegmentedFilter":
    case "RadioChoice":
    case "TabsView":
      return ["select", "setValue"];
    default:
      return ["setValue"];
  }
}

export function buildA2uiSurfaceSnapshot(
  surfaceId: string,
  surface: A2uiSurface,
  values: A2uiSurfaceFieldValues,
  hasSecretRefValue?: (secretRef: string) => boolean,
): A2uiBridgeSurfaceSnapshot {
  const root = surface.components.get("root");
  const title = root?.component === "SurfaceCard" ? readA2uiString(surface, root.title) : null;
  const capabilityAccent: A2uiCapabilityAccent =
    root?.component === "SurfaceCard" && root.capabilityAccent ? root.capabilityAccent : "neutral";

  const fields: A2uiBridgeFieldSnapshot[] = [];
  const actions: A2uiBridgeActionSnapshot[] = [];
  const merged = { ...defaultFieldValuesForSurface(surface), ...values };

  for (const node of surface.components.values()) {
    switch (node.component) {
      case "PasswordField":
      case "OtpField":
        fields.push({
          ref: `${surfaceId}:${node.fieldName}`,
          surfaceId,
          component: node.component,
          fieldName: node.fieldName,
          label: readA2uiString(surface, node.label) ?? node.fieldName,
          value: "[redacted-secret-ref]",
          secret: true,
          hasValue: Boolean(hasSecretRefValue?.(node.secretRef)),
          actions: [],
        });
        break;
      case "TextField":
      case "SelectField":
      case "ComboboxField":
      case "DateRangeField":
      case "CurrencyField":
      case "SliderField":
      case "SwitchRow":
      case "CheckboxGroup":
      case "RadioChoice":
      case "SegmentedFilter":
        fields.push({
          ref: `${surfaceId}:${node.fieldName}`,
          surfaceId,
          component: node.component,
          fieldName: node.fieldName,
          label: readA2uiString(surface, node.label) ?? node.fieldName,
          value: merged[node.fieldName] ?? "",
          secret: false,
          actions: fieldActionsFor(node.component),
        });
        break;
      case "TabsView":
        if (node.fieldName) {
          fields.push({
            ref: `${surfaceId}:${node.fieldName}`,
            surfaceId,
            component: node.component,
            fieldName: node.fieldName,
            label: node.fieldName,
            value: merged[node.fieldName] ?? node.tabs[0]?.value ?? "",
            secret: false,
            actions: fieldActionsFor(node.component),
          });
        }
        break;
      case "ActionRow":
      case "ButtonGroupRow":
        for (const item of node.actions) {
          actions.push({
            ref: `${surfaceId}:${item.intent}`,
            surfaceId,
            label: item.label,
            intent: item.intent,
            requiresConfirmation: Boolean(item.requiresConfirmation),
            disabled: Boolean(item.disabled),
          });
        }
        break;
      case "AlertDialogSurface":
        actions.push({
          ref: `${surfaceId}:${node.confirmIntent}`,
          surfaceId,
          label: node.confirmLabel,
          intent: node.confirmIntent,
          requiresConfirmation: true,
          disabled: false,
        });
        break;
      case "LivePreviewFrame":
        for (const [label, intent] of [
          ["Open browser", node.openIntent],
          ["Stop", node.haltIntent],
          ["Resume", node.resumeIntent],
        ] as const) {
          if (intent) {
            actions.push({
              ref: `${surfaceId}:${intent}`,
              surfaceId,
              label,
              intent,
              requiresConfirmation: false,
              disabled: false,
            });
          }
        }
        break;
      default:
        break;
    }
  }

  return { surfaceId, title, capabilityAccent, fields, actions };
}

/**
 * Semantic Agent Bridge for Morphy-One A2UI surfaces.
 *
 * Exposes `snapshot()` and batched `act({ steps })` with explicit owner `allow`
 * callbacks and unconditional blocking/redaction of `secretRef` inputs.
 */
export function createA2uiAgentBridge(options: A2uiBridgeOptions) {
  function snapshot(): A2uiBridgeSnapshot {
    const surfaces: A2uiBridgeSurfaceSnapshot[] = [];
    for (const [surfaceId, surface] of options.getSurfaces().entries()) {
      surfaces.push(
        buildA2uiSurfaceSnapshot(
          surfaceId,
          surface,
          options.getFieldValues(surfaceId),
          options.hasSecretRefValue,
        ),
      );
    }
    return {
      schemaVersion: "morphy_a2ui_bridge.v1",
      redacted: true,
      surfaces,
    };
  }

  async function act(input: {
    steps: readonly A2uiBridgeStep[];
    allow?: A2uiBridgeOptions["allow"];
  }): Promise<A2uiBridgeActResult> {
    const gate = input.allow ?? options.allow;
    const results: A2uiBridgeStepResult[] = [];
    let appliedCount = 0;

    for (const step of input.steps) {
      const current = snapshot();
      const allFields = current.surfaces.flatMap((surface) => surface.fields);
      const allActions = current.surfaces.flatMap((surface) => surface.actions);

      if (step.action === "triggerAction") {
        const target = allActions.find(
          (item) =>
            item.ref === step.ref ||
            item.intent === step.ref ||
            item.label.toLowerCase() === step.ref.toLowerCase(),
        );
        if (!target) {
          results.push({ ref: step.ref, action: step.action, status: "unknown_ref" });
          continue;
        }
        if (target.disabled) {
          results.push({ ref: step.ref, action: step.action, status: "denied", reason: "action_disabled" });
          continue;
        }
        const permitted = gate ? await gate(step, target) : !target.requiresConfirmation;
        if (!permitted) {
          results.push({
            ref: step.ref,
            action: step.action,
            status: "denied",
            reason: target.requiresConfirmation ? "owner_confirmation_required" : "policy_denied",
          });
          continue;
        }
        const surface = options.getSurfaces().get(target.surfaceId);
        const secretRefsPresent: string[] = [];
        if (surface && options.hasSecretRefValue) {
          for (const node of surface.components.values()) {
            if (
              (node.component === "PasswordField" || node.component === "OtpField") &&
              options.hasSecretRefValue(node.secretRef)
            ) {
              secretRefsPresent.push(node.secretRef);
            }
          }
        }
        await options.onSurfaceAction?.(target.surfaceId, target.intent, {
          fieldValues: {
            ...(surface ? defaultFieldValuesForSurface(surface) : {}),
            ...options.getFieldValues(target.surfaceId),
          },
          secretRefsPresent,
        });
        appliedCount += 1;
        results.push({ ref: step.ref, action: step.action, status: "applied" });
        continue;
      }

      const field = allFields.find(
        (item) =>
          item.ref === step.ref ||
          item.fieldName === step.ref ||
          item.label.toLowerCase() === step.ref.toLowerCase(),
      );
      if (!field) {
        results.push({ ref: step.ref, action: step.action, status: "unknown_ref" });
        continue;
      }
      if (field.secret) {
        results.push({
          ref: step.ref,
          action: step.action,
          status: "blocked_secret",
          reason: "secret_ref_owner_only",
        });
        continue;
      }
      if (gate && !(await gate(step, field))) {
        results.push({ ref: step.ref, action: step.action, status: "denied", reason: "policy_denied" });
        continue;
      }

      if (step.action === "toggle") {
        const nextBool = typeof field.value === "boolean" ? !field.value : true;
        options.setFieldValue(field.surfaceId, field.fieldName, nextBool);
        appliedCount += 1;
        results.push({ ref: step.ref, action: step.action, status: "applied" });
        continue;
      }

      const rawArg = step.args?.[0];
      if (rawArg === undefined) {
        results.push({ ref: step.ref, action: step.action, status: "invalid_args" });
        continue;
      }
      if (
        typeof rawArg === "string" ||
        (typeof rawArg === "number" && Number.isFinite(rawArg)) ||
        typeof rawArg === "boolean" ||
        (Array.isArray(rawArg) && rawArg.every((item) => typeof item === "string")) ||
        (typeof rawArg === "object" && rawArg !== null && !Array.isArray(rawArg))
      ) {
        options.setFieldValue(field.surfaceId, field.fieldName, rawArg as A2uiFieldValue);
        appliedCount += 1;
        results.push({ ref: step.ref, action: step.action, status: "applied" });
      } else {
        results.push({ ref: step.ref, action: step.action, status: "invalid_args" });
      }
    }

    return {
      results,
      appliedCount,
      snapshot: snapshot(),
    };
  }

  return { snapshot, act };
}

/** Redacted summary suitable for inclusion inside Morphy AX context snapshots. */
export function toMorphyAxA2uiSummary(snapshot: A2uiBridgeSnapshot) {
  return {
    surface_ids: snapshot.surfaces.map((surface) => surface.surfaceId),
    visible_control_ids: snapshot.surfaces.flatMap((surface) =>
      surface.fields.map((field) => field.ref),
    ),
    available_action_ids: snapshot.surfaces.flatMap((surface) =>
      surface.actions.filter((action) => !action.disabled).map((action) => action.intent),
    ),
    redacted_secret_field_count: snapshot.surfaces.reduce(
      (count, surface) => count + surface.fields.filter((field) => field.secret).length,
      0,
    ),
  };
}
