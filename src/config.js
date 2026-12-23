// Public settings for the web app. These are safe to publish: the publishable key only works
// together with the Row Level Security rules in the database (NFR-07). Never put a secret key here.
export const SUPABASE_URL = 'https://xwsyopnrlkojrhkntens.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_hu3t8a9ZXUn5H2W5gOcoBw_C74CkdlS';

// Sign-in methods (CR-06). googlePage is the address of the Apps Script sign-in page (apps-script-signin); while it is
// empty, the Google button is hidden. The email link stays as the backup. When IT sets up standard Google sign-in in
// Supabase, set google: true and googlePage: ''.
export const SIGN_IN = { googlePage: 'https://script.google.com/a/macros/firstcircle.com/s/AKfycbwAE8FArewf-ObfcZ75dpbwpPsz6siIBrUAJaQy8W45SbKVDFlQD9SQD2xw7PQ9v7jj/exec', google: false, email: true };

export const COMPANY_DOMAIN = 'firstcircle.com';
export const QUEUE_MAX = 3;
// Shown at the bottom of the app as "Test Build Version X.Y.Z". Matches the test-build-X.Y.Z branch of each release.
export const APP_VERSION = '1.13.0';
