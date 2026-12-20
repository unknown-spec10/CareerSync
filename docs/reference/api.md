# API reference

<!-- GENERATED FILE — edit the routers, then run `python scripts/docs_guard.py --write` -->

Every HTTP route this service exposes, extracted from the router decorators in
`backend/app/`. Paths are the full mounted paths; handlers live in the file recorded in
[architecture/backend.md](../architecture/backend.md).

`Auth` is read from the handler's dependency: `user` requires a valid bearer token and,
where the handler declares `require_role("student")`, the student role; `admin` requires an
admin role; `-` is public (the interview abandon beacon is authorised by an HMAC query token).

Routes are verified against the code by `pytest tests/test_docs.py`, so this file cannot
silently drift.

## Learning paths

| Method | Path | Handler | Auth |
|---|---|---|---|
| `POST` | `/api/interview/generate-learning-path/{session_id}` | `trigger_generate_learning_path` | user |
| `GET` | `/api/learning-paths/applicant/{applicant_id}` | `get_learning_paths_by_applicant` | user |
| `GET` | `/api/learning-paths/by-session/{session_id}` | `get_learning_path_by_session` | user |
| `POST` | `/api/learning-paths/generate` | `trigger_standalone_learning_path` | user |
| `GET` | `/api/learning-paths/me` | `get_my_learning_paths` | user |
| `GET` | `/api/learning-paths/{path_id}` | `get_learning_path_by_id` | user |
| `PATCH` | `/api/learning-paths/{path_id}` | `rename_learning_path` | user |
| `GET` | `/api/learning-paths/{path_id}/calendar.ics` | `export_learning_path_calendar` | user |
| `POST` | `/api/learning-paths/{path_id}/complete` | `mark_learning_path_completed` | user |
| `POST` | `/api/learning-paths/{path_id}/delete` | `soft_delete_learning_path` | user |
| `PATCH` | `/api/learning-paths/{path_id}/progress` | `update_learning_path_progress` | user |
| `POST` | `/api/learning-paths/{path_id}/restore` | `restore_learning_path` | user |
| `PATCH` | `/api/learning-paths/{path_id}/schedule` | `update_learning_path_schedule` | user |

## Authentication

| Method | Path | Handler | Auth |
|---|---|---|---|
| `DELETE` | `/api/auth/account` | `delete_own_account` | user |
| `POST` | `/api/auth/account/deletion/cancel` | `cancel_account_deletion` | - |
| `PATCH` | `/api/auth/change-password` | `change_password` | user |
| `PATCH` | `/api/auth/deactivate` | `deactivate_account` | user |
| `DELETE` | `/api/auth/email-change` | `cancel_email_change` | user |
| `POST` | `/api/auth/email-change/confirm` | `confirm_email_change` | user |
| `POST` | `/api/auth/email-change/request` | `request_email_change` | user |
| `POST` | `/api/auth/email-change/resend` | `resend_email_change_code` | user |
| `GET` | `/api/auth/export` | `export_account_data` | user |
| `POST` | `/api/auth/forgot-password` | `forgot_password` | - |
| `GET` | `/api/auth/google/callback` | `google_callback` | - |
| `POST` | `/api/auth/google/exchange` | `google_exchange` | - |
| `GET` | `/api/auth/google/login` | `google_login` | - |
| `POST` | `/api/auth/login` | `login` | - |
| `GET` | `/api/auth/me` | `get_current_user_info` | user |
| `PATCH` | `/api/auth/profile` | `update_profile` | user |
| `DELETE` | `/api/auth/profile/picture` | `delete_profile_picture` | user |
| `POST` | `/api/auth/profile/picture` | `upload_profile_picture` | user |
| `POST` | `/api/auth/register` | `register` | - |
| `POST` | `/api/auth/resend-verification` | `resend_verification_email` | - |
| `POST` | `/api/auth/reset-password` | `reset_password` | - |
| `POST` | `/api/auth/verify-code` | `verify_code` | - |
| `POST` | `/api/auth/verify-email` | `verify_email_disabled` | - |

## Admin

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/api/admin/audit-logs` | `admin_list_audit_logs` | admin |
| `GET` | `/api/admin/companies` | `admin_list_tracked_companies` | admin |
| `POST` | `/api/admin/companies` | `admin_upsert_tracked_company` | admin |
| `GET` | `/api/admin/config` | `admin_list_config` | admin |
| `POST` | `/api/admin/credits/adjust` | `admin_adjust_credits` | admin |
| `GET` | `/api/admin/credits/transactions` | `admin_list_credit_transactions` | admin |
| `PATCH` | `/api/admin/employers/{employer_id}/verify` | `admin_verify_employer` | admin |
| `GET` | `/api/admin/jobs` | `admin_list_jobs` | admin |
| `POST` | `/api/admin/jobs/sync` | `admin_sync_external_jobs` | admin |
| `GET` | `/api/admin/jobs/{job_id}` | `admin_get_job_detail` | admin |
| `POST` | `/api/admin/jobs/{job_id}/approve` | `admin_approve_job` | admin |
| `POST` | `/api/admin/jobs/{job_id}/reject` | `admin_reject_job` | admin |
| `GET` | `/api/admin/overview` | `admin_overview` | admin |
| `GET` | `/api/admin/users` | `admin_list_users` | admin |
| `POST` | `/api/admin/users/purge-deleted` | `admin_purge_scheduled_deleted_users` | admin |
| `DELETE` | `/api/admin/users/{user_id}` | `admin_delete_user` | admin |
| `GET` | `/api/admin/users/{user_id}` | `admin_get_user_detail` | admin |
| `PATCH` | `/api/admin/users/{user_id}` | `admin_update_user` | admin |

## Applications

| Method | Path | Handler | Auth |
|---|---|---|---|
| `POST` | `/api/jobs/{job_id}/apply` | `apply_to_job` | user |
| `POST` | `/api/student/applications/external` | `create_external_job_application` | user |
| `POST` | `/api/student/cover-letter/generate` | `generate_cover_letter` | user |

## Credits

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/api/credits/balance` | `get_credit_balance` | user |
| `POST` | `/api/credits/downgrade` | `downgrade_to_free` | user |
| `GET` | `/api/credits/transactions` | `get_credit_transactions` | user |
| `GET` | `/api/credits/transactions/export` | `export_credit_transactions_csv` | user |
| `GET` | `/api/credits/transactions/ledger` | `get_credit_transactions_ledger` | user |
| `POST` | `/api/credits/upgrade` | `upgrade_to_premium` | user |

## Jobs

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/api/job/{job_id}` | `get_job_details` | - |
| `GET` | `/api/jobs` | `get_jobs` | - |
| `GET` | `/api/jobs/{job_id}` | `get_unified_job_details` | - |
| `POST` | `/api/jobs/{job_id}/click` | `track_external_job_click` | user |
| `GET` | `/api/student/notifications` | `list_student_notifications` | user |
| `POST` | `/api/student/notifications/read-all` | `mark_all_student_notifications_read` | user |
| `POST` | `/api/student/notifications/{notification_id}/read` | `mark_student_notification_read` | user |
| `GET` | `/api/student/saved-searches` | `list_saved_searches` | user |
| `POST` | `/api/student/saved-searches` | `create_saved_search` | user |
| `DELETE` | `/api/student/saved-searches/{search_id}` | `delete_saved_search` | user |
| `PATCH` | `/api/student/saved-searches/{search_id}` | `update_saved_search` | user |

## Media

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/api/media/avatar/{user_id}` | `get_avatar` | - |

## Static files

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/static/{file_path:path}` | `serve_static_file` | user |

## Student profile and applications

| Method | Path | Handler | Auth |
|---|---|---|---|
| `PATCH` | `/api/jobs/{job_id}/application` | `upsert_external_job_application` | user |
| `GET` | `/api/me/applications` | `get_my_applications` | user |
| `GET` | `/api/student/applicant` | `get_current_student_applicant` | user |
| `GET` | `/api/student/applications/jobs` | `get_student_job_applications` | user |
| `DELETE` | `/api/student/applications/{application_id}` | `delete_external_job_application` | user |
| `PATCH` | `/api/student/applications/{application_id}` | `update_student_job_application` | user |
| `PATCH` | `/api/student/applications/{application_id}/status` | `update_student_job_application_status` | user |
| `GET` | `/api/student/profile` | `get_student_profile` | user |
| `PATCH` | `/api/student/profile` | `update_student_profile` | user |
| `GET` | `/api/student/resume/preview` | `preview_resume` | user |
| `POST` | `/api/student/resume/preview-token` | `mint_resume_preview_token` | user |
| `GET` | `/api/student/resume/scorecard` | `get_student_resume_scorecard` | user |
| `GET` | `/api/student/resumes` | `list_student_resumes` | user |
| `POST` | `/api/student/resumes/generate` | `generate_student_resume` | user |
| `POST` | `/api/student/resumes/preview` | `preview_student_resume_pdf` | user |
| `DELETE` | `/api/student/resumes/{upload_id}` | `delete_student_resume` | user |
| `PATCH` | `/api/student/resumes/{upload_id}` | `update_student_resume` | user |

## Recommendations

| Method | Path | Handler | Auth |
|---|---|---|---|
| `POST` | `/api/applicant/{applicant_id}/generate-recommendations` | `generate_recommendations_for_applicant` | user |
| `GET` | `/api/recommendations/{applicant_id}` | `get_applicant_recommendations` | user |
| `PATCH` | `/api/recommendations/{applicant_id}/jobs/{job_id}/dismiss` | `toggle_dismissed_recommendation` | user |
| `PATCH` | `/api/recommendations/{applicant_id}/jobs/{job_id}/save` | `toggle_saved_recommendation` | user |

## Resume upload and parsing

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/api/applicant/{applicant_id}` | `get_applicant_details` | user |
| `POST` | `/api/student/resumes/import-linkedin` | `import_linkedin_pdf` | user |
| `POST` | `/api/upload/resume` | `upload_resume` | user |
| `POST` | `/parse/{applicant_id}` | `parse_applicant` | user |
| `POST` | `/upload` | `upload_resume` | user |

## Service health

| Method | Path | Handler | Auth |
|---|---|---|---|
| `GET` | `/` | `root_endpoint` | - |
| `GET` | `/api/health` | `health_check` | - |
| `GET` | `/api/health/deep` | `health_deep` | - |
| `GET` | `/health` | `health_check` | - |
| `GET` | `/health/deep` | `health_deep` | - |

## Other

| Method | Path | Handler | Auth |
|---|---|---|---|
| `POST` | `/api/billing/checkout-session` | `post_billing_checkout_session` | user |
| `POST` | `/api/billing/portal-session` | `post_billing_portal_session` | user |
| `POST` | `/api/billing/webhook` | `post_billing_webhook` | - |
| `GET` | `/api/interview/ai-guru` | `get_ai_guru_legacy` | user |
| `POST` | `/api/interview/ai-guru/coach` | `coach_ai_guru_legacy` | user |
| `POST` | `/api/interview/ai-guru/refresh` | `refresh_ai_guru_legacy` | user |
| `POST` | `/api/interview/transcribe` | `transcribe_audio` | user |
| `GET` | `/api/live-interview/active` | `get_active_session` | user |
| `GET` | `/api/live-interview/ai-guru` | `get_ai_guru` | user |
| `POST` | `/api/live-interview/ai-guru/coach` | `coach_ai_guru` | user |
| `POST` | `/api/live-interview/ai-guru/refresh` | `refresh_ai_guru` | user |
| `GET` | `/api/live-interview/history` | `get_live_history` | user |
| `GET` | `/api/live-interview/problems` | `list_problems` | user |
| `POST` | `/api/live-interview/sessions` | `create_session` | user |
| `GET` | `/api/live-interview/{session_id}` | `get_session` | user |
| `POST` | `/api/live-interview/{session_id}/abandon` | `abandon_session` | user |
| `POST` | `/api/live-interview/{session_id}/copilot` | `copilot` | user |
| `GET` | `/api/live-interview/{session_id}/debrief` | `get_debrief` | user |
| `POST` | `/api/live-interview/{session_id}/end` | `end_session` | user |
| `POST` | `/api/live-interview/{session_id}/events` | `post_events` | user |
| `POST` | `/api/live-interview/{session_id}/execute` | `execute_code` | user |
| `POST` | `/api/live-interview/{session_id}/pause` | `pause_session` | user |
| `POST` | `/api/live-interview/{session_id}/resume` | `resume_session` | user |
| `POST` | `/api/live-interview/{session_id}/retry-eval` | `retry_evaluation` | user |
| `POST` | `/api/live-interview/{session_id}/start` | `start_session` | user |
| `POST` | `/api/live-interview/{session_id}/turn` | `interviewer_turn` | user |

---

**133 routes.** Regenerate after changing a decorated path: `python scripts/docs_guard.py --write`.
