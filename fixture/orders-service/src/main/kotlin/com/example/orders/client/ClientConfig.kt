package com.example.orders.client

import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.web.client.RestTemplate
import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.reactive.function.client.support.WebClientAdapter
import org.springframework.web.service.invoker.HttpServiceProxyFactory

@Configuration
class ClientConfig {

    @Bean
    fun restTemplate(): RestTemplate = RestTemplate()

    /** Where `CatalogClient`'s base URL actually comes from — the interface only carries the prefix. */
    @Bean
    fun catalogClient(@Value("\${catalog.base-url}") baseUrl: String): CatalogClient {
        val client = WebClient.builder().baseUrl(baseUrl).build()
        val factory = HttpServiceProxyFactory.builderFor(WebClientAdapter.create(client)).build()
        return factory.createClient(CatalogClient::class.java)
    }
}
