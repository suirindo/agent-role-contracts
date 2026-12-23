/** Stable G1 declaration binding; no authority or execution. */
import schemas from './schemas.core.generated.mjs';
import * as validation from './validation.mjs';
import {createActionBinding} from './action-binding-factory.mjs';
/**
 * G1 binding check. `subject_digest` is SHA-256 over the canonical JSON of
 * {profile, bundle, task, action}, so it detects any change to those three
 * declarations (key order excepted) and a mismatching profile. It also checks
 * that the declared reviews and approval are internally consistent with the
 * task route. It does NOT authenticate who wrote the reviews or the human
 * approval, does not prove they happened, and grants no authority; the report
 * flags state this. Real approval is the host's responsibility.
 */
export const {describeTaskAction,validateTaskActionBinding}=createActionBinding({schemas,validation,profile:'task-action/0.3'});
