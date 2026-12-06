export interface LandingPaymentMethodItem {
  id: string;
  label: string;
}

// Keep empty until live checkout payment methods beyond regional mobile providers are configured globally.
export const ENABLED_PAYMENT_METHODS: LandingPaymentMethodItem[] = [];
