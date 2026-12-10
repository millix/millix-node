-- cloud sync (listHibernatedTransactionID): a shard's hibernated
-- transactions (status 2) in id order from a cursor. InnoDB keeps the
-- primary key (transaction_id) after status in this index, so a page is a
-- range read in order, without sorting every hibernated transaction.
CREATE INDEX transaction_status ON `transaction` (`status`);
