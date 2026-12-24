import { SettingsGroup, SettingsRow } from "../../components/app-ui/settings-ui";

// Stands in for the real Vault list, which has its own layout suites; this
// rehearsal measures the tab that hosts it.
export function SyntheticSecretsListGroup() {
  return (
    <div data-testid="synthetic-secrets">
      <SettingsGroup title="Logins" separatorInset>
        <SettingsRow title="example.test" description="owner@example.test · ••••••••" chevron onClick={() => {}} />
        <SettingsRow title="another.example.test" description="owner@example.test · ••••••••" chevron onClick={() => {}} />
      </SettingsGroup>
    </div>
  );
}
