/** Zero-network boundary stub for standalone local IndexedDB / layout fixtures. */
export const PrivateMailStateService = {
  readCached: async () => null,
  read: async () => null,
  write: async () => {
    throw new Error("Private mail state is outside the local fixture.");
  },
};

export const app = {};
export const auth = { currentUser: null, settings: {} };
export const getRecaptchaVerifier = () => null;
export const prepareRecaptchaVerifier = async () => null;
export const resetRecaptcha = () => {};
