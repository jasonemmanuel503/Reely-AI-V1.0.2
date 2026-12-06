export interface LandingTestimonial {
  quote: string;
  name: string;
  role: string;
  sample: boolean;
  avatarTone: 'orange' | 'violet' | 'mint';
}

export const LANDING_TESTIMONIALS: LandingTestimonial[] = [
  {
    quote: 'I used to spend a weekend on one video. Now I review scenes and post the same day.',
    name: 'Sample name',
    role: 'Content creator',
    sample: true,
    avatarTone: 'orange',
  },
  {
    quote: 'The ad exports in three sizes saved me a lot of editing.',
    name: 'Sample name',
    role: 'Online seller',
    sample: true,
    avatarTone: 'violet',
  },
  {
    quote: 'Keeping the same character across scenes finally made my stories feel consistent.',
    name: 'Sample name',
    role: 'Storyteller',
    sample: true,
    avatarTone: 'mint',
  },
];
