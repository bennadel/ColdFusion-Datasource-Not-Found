CREATE TABLE IF NOT EXISTS `widget` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`name` varchar(50) NOT NULL,
	PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO `widget` ( `name` ) VALUES ( 'hello world' );
