-- Clear legacy hardcoded 'OpenInbox' instance.name value if previously saved as default,
-- allowing APP_NAME (defaulting to 'Agentic') to take effect until customized in Admin Settings.
DELETE FROM settings WHERE key = 'instance.name' AND value = 'OpenInbox';
