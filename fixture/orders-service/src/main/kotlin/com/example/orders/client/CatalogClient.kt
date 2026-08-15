package com.example.orders.client

import java.math.BigDecimal
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.service.annotation.GetExchange
import org.springframework.web.service.annotation.HttpExchange

/**
 * Product data. The framework's own declarative client — no Feign on the classpath for this one.
 * The base URL is on the `WebClient` this interface is proxied over, in `ClientConfig`.
 */
@HttpExchange(url = "/api/catalog", accept = ["application/json"])
interface CatalogClient {

    @GetExchange("/items/{sku}")
    fun item(@PathVariable sku: String): CatalogItem

    @GetExchange("/items")
    fun search(
        @RequestParam query: String,
        @RequestParam(defaultValue = "20") limit: Int,
    ): List<CatalogItem>
}

data class CatalogItem(
    val sku: String,
    val name: String,
    val priceMinor: Long,
    val currency: String,
    val available: Boolean,
    val category: String,
)
