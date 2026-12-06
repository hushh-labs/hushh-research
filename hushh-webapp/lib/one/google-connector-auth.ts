import { Capacitor } from '@capacitor/core';
import {
  isValidatedAuthSessionOwnerCurrent,
  matchesValidatedFirebaseIdentity,
  snapshotValidatedAuthSessionPrincipal,
} from '@/lib/auth/session-owner';
import { GoogleConnectorAuth } from '@/lib/capacitor/google-connector-auth';
import { AuthService } from '@/lib/services/auth-service';

export async function openGoogleConnectorAuth(authorizationUrl: string, redirectUri: string): Promise<string> {
  const platform = typeof Capacitor.getPlatform === 'function' ? Capacitor.getPlatform() : 'web';
  const isNative = platform === 'ios' || platform === 'android';
  const principal = snapshotValidatedAuthSessionPrincipal();
  const initialJsUid = AuthService.getCurrentUser()?.uid || undefined;
  const expectedUserId = initialJsUid ?? (isNative ? principal?.firebaseUid : undefined);
  if (!expectedUserId) throw new Error('PRIVATE_AGENT_SIGN_IN_REQUIRED');
  const devEnabled = process.env.NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED === 'true' &&
    ['dev', 'development', 'uat'].includes(process.env.NEXT_PUBLIC_APP_ENV ?? '');
  const result = await GoogleConnectorAuth.open({ authorizationUrl, redirectUri, expectedUserId, devEnabled });
  const stillCurrent =
    matchesValidatedFirebaseIdentity(expectedUserId, AuthService.getCurrentUser()?.uid, {
      isNative,
      initialJsFirebaseUid: initialJsUid,
    }) && (!principal || isValidatedAuthSessionOwnerCurrent(principal));
  if (!stillCurrent) throw new Error('POD_OWNER_CHANGED');
  return result.redirectUrl;
}
