delete from tasks where organization_id in (select id from organizations where slug like 'restore-drill-%');
delete from deals where organization_id in (select id from organizations where slug like 'restore-drill-%');
delete from properties where organization_id in (select id from organizations where slug like 'restore-drill-%');
delete from leads where organization_id in (select id from organizations where slug like 'restore-drill-%');
delete from organizations where slug like 'restore-drill-%';
