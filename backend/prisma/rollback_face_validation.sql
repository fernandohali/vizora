-- Rollback seguro do módulo de validação facial avançada.
-- Remove apenas as novas tabelas e enums adicionados nesta feature;
-- NÃO altera cameras, access_events, monitored_events, counting_lines,
-- occupancy_samples, operator_adjustments, camera_status_logs nem users.

DROP TABLE IF EXISTS biometric_audit_logs CASCADE;
DROP TABLE IF EXISTS identity_verifications CASCADE;
DROP TABLE IF EXISTS face_samples CASCADE;
DROP TABLE IF EXISTS person_records CASCADE;
DROP TABLE IF EXISTS biometric_policies CASCADE;

DROP TYPE IF EXISTS "VerificationStatus";
DROP TYPE IF EXISTS "LegalBasisType";
DROP TYPE IF EXISTS "FaceSampleStatus";
DROP TYPE IF EXISTS "PersonBiometricState";

