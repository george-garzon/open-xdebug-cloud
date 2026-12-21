ARG PHP_VERSION=8.3
FROM php:${PHP_VERSION}-cli
ARG XDEBUG_VERSION=
RUN pecl install "xdebug${XDEBUG_VERSION:+-$XDEBUG_VERSION}" && docker-php-ext-enable xdebug
COPY app /app
WORKDIR /app
