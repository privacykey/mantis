CREATE INDEX IF NOT EXISTS "notifications_key_idx" ON "notifications" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notifications_destination_idx" ON "notifications" USING btree ("destination_id") WHERE destination_id IS NOT NULL;
