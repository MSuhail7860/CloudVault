const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const isValidEmailAddress = (email: string): boolean =>
  email.length <= 254 && EMAIL_ADDRESS_PATTERN.test(email);
