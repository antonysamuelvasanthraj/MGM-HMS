// The pharmacy bill prints on the same sheet as every other bill — see bill-print.js. Kept for older imports.
import { billDoc } from './bill-print.js';
export { rupeesInWords } from './bill-print.js';
export const pharmacyInvoice = (b) => billDoc(b).html;
